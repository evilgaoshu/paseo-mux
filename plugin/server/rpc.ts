import { BackendError } from "./backend/types.js";
import { access, constants, stat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, isAbsolute, join } from "node:path";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";

// Derived from the SDK: Paseo's compiler can't resolve @getpaseo/client in an install without node_modules.
type PaseoApi = PluginHandlerContext["paseo"];
import { herdrPaneCreateRpc, herdrAgentRestartRpc, herdrChatAllowShellRpc, herdrChatShellAcknowledgeRpc, herdrChatReadyRpc, herdrChatReconnectRpc, herdrDiagnosticsRpc, herdrDuplicatesArchiveRpc, herdrFoldersSuggestRpc, herdrOverviewRpc, herdrQuotaRefreshAgyRpc, herdrTargetRpc, herdrWorkspaceCreateRpc, type BackendsHealth, type CompanionStatus, type HerdrTarget, type FolderSuggestion, type OverviewAgent, type OverviewTab, type OverviewWorkspace, type PaseoUsageGuard } from "../shared/rpc.js";
import type { BackendMode } from "../shared/settings.js";
import { parseBinding, sameRef, sessionRefOf, type Binding } from "./binding.js";
import { expandHome, suggestFolders } from "./folders.js";
import { restartAgent } from "./restart.js";
import { buildDiagnostics, type DiagnosticsInput } from "./diagnostics.js";
import { PLUGIN_VERSION } from "./plugin-version.js";
import type { BoundSessions, OpenSessions } from "./bound-sessions.js";
import { attachArgs, attachCommand, terminalAttachArgs, terminalAttachCommand } from "./herdr-commands.js";
import { resolveSocketPath } from "./herdr/socket-path.js";
import { listPaneTargets } from "./backend/targets.js";
import { type AgentInfo, type AgentSessionRef, type PaneProcessInfo, IntegrationListResultSchema, PaneProcessInfoResultSchema, PaneListResultSchema, PingResultSchema, TabListResultSchema, TabCreatedResultSchema, WorkspaceCreatedResultSchema, WorkspaceListResultSchema } from "./backend/protocol.js";
import type { ReadyTarget } from "./herdr/target.js";
import type { HarnessAdapter, HarnessHostContext, QuotaSnapshot } from "./harness/types.js";
import { adapterAcceptsKind, createResolver, type AdapterResolver } from "./harness/resolve.js";
import { createCompositeBackend, isHerdrCoreBackendId, isRexBackendId, isTmuxBackendId, type PaneBackendClient } from "./backend/composite.js";
import { StateStamper, TranscriptSummaryCache, EMPTY_SUMMARY, cacheInfo, laterIso, pickLastActivity, type TranscriptSummary } from "./activity.js";
import { checkPaseoUsageGuard } from "./paseo-usage-guard.js";
import { refreshAgyQuotaManual } from "./quota.js";

export interface ManagementDeps {
  /**
   * `enabled` gates each adapter's overview presence (defaults to true). `piEnabled` is preserved for
   * backward-compatible clients. `backendMode` selects `"auto"` (Herdr + herdr-core + tmux), `"herdr"`, `"herdr-core"`, or `"tmux"`.
   */
  readTarget(): Promise<{ target: HerdrTarget; piEnabled: boolean; backendMode?: BackendMode; enabled?(adapterId: string): boolean }>;
  ensureReady(target: HerdrTarget): Promise<ReadyTarget>;
  /** Single-backend request runner (tests); production always supplies the multi-backend clients below. */
  request?(socketPath: string, method: string, params?: object): Promise<unknown>;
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
  /** Absolute path of the `herdr` CLI, or null. Defaults to a PATH lookup. */
  findHerdr?(): Promise<string | null>;
  /** Tests: replaces the in-place restart. */
  restart?: typeof restartAgent;
  /** Bound chats awaiting `herdr.chat.ready`. */
  boundSessions?: BoundSessions;
  /** The plugin's `allowShell` gate: its enable epoch while the setting is on, else null. Shell input can only be turned on while it is open. Absent = closed. */
  shellEpoch?: () => Promise<number | null>;
  /** Open conversations by Paseo agent id (`herdr.chat.allow-shell`). */
  openSessions?: OpenSessions;
  /** Environment the CLI would resolve its socket with; defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /**
   * Optional legacy override for the primary companion status check (used by tests). When absent, status is
   * collected directly from registered adapters implementing `HarnessAdapter.companionStatus`.
   */
  companionStatus?(): Promise<CompanionStatus>;
  /** Optional override for the Paseo ToS safety check (`daemon.usage.enabled`); defaults to reading `$PASEO_HOME/config.json`. */
  paseoUsageGuard?(): Promise<PaseoUsageGuard>;
  /**
   * How often a server-side loop samples Herdr to stamp status changes (ms). Absent = no loop, so no agent has a
   * state-change time. The loop starts with the first overview call and never starts Herdr.
   */
  statePollMs?: number;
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
  /** Tests: replaces manual Antigravity quota refresh (`agy -p "/usage"`). */
  refreshAgyQuota?: typeof refreshAgyQuotaManual;
  /** Minimum cooldown between manual Antigravity quota refreshes, in ms. Defaults to 60s. */
  agyQuotaCooldownMs?: number;
}

/** First executable `herdr` on PATH. Paseo terminals run commands without a shell, so pass an absolute path. */
export async function findOnPath(name: string, env: Readonly<Record<string, string | undefined>> = process.env): Promise<string | null> {
  for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const candidate = join(dir, name);
    if (await access(candidate, constants.X_OK).then(() => true, () => false)) return candidate;
  }
  return null;
}

/** Longest the overview waits for one agent's session-file facts; past it the row simply has none (the read carries on in the background). */
export const FACTS_DEADLINE_MS = 1500;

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

/** A Paseo chat owned by a herdr-* provider, with the Herdr binding decoded from its persistence. */
export interface HerdrChat {
  agentId: string;
  herdrSession: string | null;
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
}

/** Every unarchived Paseo chat owned by one of the registered harness providers. */
export async function herdrChats(paseo: PaseoApi, harnesses: readonly HarnessAdapter[]): Promise<HerdrChat[]> {
  // Keyed by agent id: a list whose order shifts between pages can return one chat twice; the newest copy wins.
  const chats = new Map<string, HerdrChat>();
  const byProvider = new Map(harnesses.map((adapter) => [`herdr-${adapter.id}`, adapter]));
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const result = await paseo.agents.list({ page: { limit: 200, ...(cursor ? { cursor } : {}) } });
    for (const { agent } of result.entries) {
      const adapter = byProvider.get(agent.provider);
      const persistence = adapter && !agent.archivedAt ? decodePluginPersistence(agent.persistence) : null;
      if (!adapter || !persistence) continue;
      try {
        const binding = parseBinding({ version: persistence.version, data: persistence.data as never }, adapter);
        const chat: HerdrChat = {
          agentId: agent.id, herdrSession: binding.herdrSession, terminalId: binding.terminalId, harness: adapter.label,
          harnessId: adapter.id, sessionRef: binding.sessionRef,
          title: agent.title ?? null, cwd: agent.cwd,
          lastActivityAt: activityTime(agent.lastUserMessageAt, agent.updatedAt),
          ...(binding.occupant ? { occupant: { pid: binding.occupant.pid, tty: binding.occupant.tty } } : {}),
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

const chatKey = (herdrSession: string | null, terminalId: string) => `${herdrSession ?? ""}\0${terminalId}`;
const timestamp = (iso: string) => Date.parse(iso) || 0;
const newestFirst = (a: HerdrChat, b: HerdrChat) => timestamp(b.lastActivityAt) - timestamp(a.lastActivityAt) || a.agentId.localeCompare(b.agentId);

/** Activity includes a reply arriving after the user's last message. */
function activityTime(userMessageAt: string | null | undefined, updatedAt: string): string {
  return userMessageAt && timestamp(userMessageAt) > timestamp(updatedAt) ? userMessageAt : updatedAt;
}

/** The foreground process of terminals hosting a pane-mode chat that bound a process; `null` when Herdr could not say. */
type PaneProcesses = ReadonlyMap<string, PaneProcessInfo | null>;

/**
 * Pane-mode bindings carry no native session ref, so the persisted occupant is the only evidence that the
 * agent in the terminal is still the one the chat was bound to. Reads one `pane.process_info` per such
 * terminal; a terminal nobody bound a process to costs nothing.
 */
async function paneProcesses(
  chats: readonly HerdrChat[],
  agents: ReadonlyMap<string, AgentInfo>,
  target: HerdrTarget,
  resolver: AdapterResolver,
  read: (method: string, params: Record<string, unknown>) => Promise<unknown>,
): Promise<PaneProcesses> {
  const panes = new Map<string, AgentInfo>();
  for (const chat of chats) {
    const agent = agents.get(chat.terminalId);
    const adapter = resolver.byId(chat.harnessId);
    const needsOccupantCheck =
      adapter?.binding === "pane" ||
      (adapter?.binding === "native-ref" && adapter.sessionRefTiming === "lazy" && chat.sessionRef === null);
    if (chat.herdrSession === target.herdrSession && agent && chat.occupant && needsOccupantCheck) {
      panes.set(chat.terminalId, agent);
    }
  }
  return new Map(await Promise.all([...panes].map(async ([terminalId, agent]): Promise<[string, PaneProcessInfo | null]> => {
    try {
      const { process_info: info } = PaneProcessInfoResultSchema.parse(await read("pane.process_info", { pane_id: agent.pane_id }));
      // An alias answer (Herdr resolved a moved pane id) is not evidence about this terminal.
      return [terminalId, info.pane_id === agent.pane_id ? info : null];
    } catch {
      return [terminalId, null];
    }
  })));
}

/** The same replacement test the session applies on validation: not the harness, another pid, or another tty. */
function occupantReplaced(adapter: HarnessAdapter, occupant: NonNullable<HerdrChat["occupant"]>, info: PaneProcessInfo): boolean {
  const pid = info.foreground_process_group_id;
  return !pid || !adapter.isOccupant(info) || pid !== occupant.pid || (info.tty ?? null) !== occupant.tty;
}

/** A terminal can host a new native conversation after /new; keep its older chats separate. */
function liveChat(chat: HerdrChat, agents: ReadonlyMap<string, AgentInfo>, target: HerdrTarget, resolver: AdapterResolver, processes?: PaneProcesses): AgentInfo | undefined {
  if (chat.herdrSession !== target.herdrSession) return undefined;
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
  owner: HerdrChat;
  duplicates: HerdrChat[];
}

/**
 * F4: reconcile the chats bound to each live Herdr agent. The owner is the newest live chat
 * (deterministic; ties by agent id); the other live chats on the same terminal are reported as
 * `duplicates` so the client can archive them — the server never archives from a read RPC.
 * Chats that are no longer live (an older native conversation after /new) stay separate.
 */
export function reconcileChats(
  chats: HerdrChat[],
  live: ReadonlyMap<string, AgentInfo>,
  target: HerdrTarget,
  resolver: AdapterResolver,
  processes?: PaneProcesses,
): Map<string, ReconciledTerminal> {
  const out = new Map<string, ReconciledTerminal>();
  for (const chat of chats.filter((chat) => liveChat(chat, live, target, resolver, processes)).sort(newestFirst)) {
    const key = chatKey(chat.herdrSession, chat.terminalId);
    const entry = out.get(key);
    if (entry) entry.duplicates.push(chat);
    else out.set(key, { owner: chat, duplicates: [] });
  }
  return out;
}

/**
 * The adapter a Herdr pane's overview row belongs to: the terminal's owner chat keeps the
 * adapter it was bound with (a saved fallback chat survives the pane being detected as a
 * specific kind); a chat-less pane routes to the adapter for new work.
 */
function ownerAdapter(
  reconciled: Map<string, ReconciledTerminal>,
  agent: AgentInfo,
  target: HerdrTarget,
  resolver: AdapterResolver,
): HarnessAdapter | undefined {
  const owner = reconciled.get(chatKey(target.herdrSession, agent.terminal_id))?.owner;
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

function backendKindOfId(id: string): "herdr" | "herdr-core" | "tmux" | "rex" {
  if (isHerdrCoreBackendId(id)) return "herdr-core";
  if (isRexBackendId(id)) return "rex";
  if (isTmuxBackendId(id)) return "tmux";
  return "herdr";
}

export function registerManagementRpcs(server: Pick<PluginServerContext, "handle">, deps: ManagementDeps): () => void {
  const request = deps.request ?? (async (): Promise<unknown> => {
    throw new BackendError("no_backend", "No terminal backend is configured");
  });
  const check = deps.checkDirectory ?? checkDirectory;
  const home = () => (deps.homedir ?? homedir)();
  const resolver = deps.resolver ?? createResolver(deps.harnesses);
  const targets = (socketPath: string) => (method: string, params?: Record<string, unknown>) => request(socketPath, method, params);
  const now = deps.now ?? Date.now;
  const reconnectCooldownMs = deps.reconnectCooldownMs ?? 20_000;
  const reconnectInFlight = new Set<string>();
  const reconnectLastAttempt = new Map<string, number>();
  const transcripts = deps.transcripts ?? new TranscriptSummaryCache();
  const stamper = new StateStamper();
  const hostContext = (): HarnessHostContext => ({ home: home(), env: deps.env ?? process.env });
  const sessionRootsFor = (adapter: HarnessAdapter): string[] =>
    deps.sessionRoots ? deps.sessionRoots(adapter.id) : (adapter.sessionRoots?.(hostContext()) ?? []);
  const enabledMap = (enabled: (adapterId: string) => boolean): Record<string, boolean> =>
    Object.fromEntries(deps.harnesses.map((adapter) => [adapter.id, enabled(adapter.id)]));

  const hasMultiBackend = Boolean(deps.tmuxClient || deps.herdrCoreClient || deps.rexClient);
  const resolveHerdrCoreClient = async (): Promise<PaneBackendClient | null> => {
    if (!deps.herdrCoreClient) return null;
    return typeof deps.herdrCoreClient === "function" ? await deps.herdrCoreClient() : deps.herdrCoreClient;
  };
  const resolveRexClient = async (): Promise<PaneBackendClient | null> => {
    if (!deps.rexClient) return null;
    return typeof deps.rexClient === "function" ? await deps.rexClient() : deps.rexClient;
  };

  /**
   * Resolve the active request runner + per-backend health. When none of `deps.herdrCoreClient`,
   * `deps.rexClient`, or `deps.tmuxClient` is present (single-backend unit tests), uses `deps.ensureReady`/`deps.request`;
   * otherwise composes all configured modern backends (`herdr-core`, `rex`, `tmux`) under `backendMode`.
   */
  const resolveActiveBackend = async (
    target: HerdrTarget,
    mode: BackendMode | undefined,
    opts: { allowAutoStart: boolean },
  ): Promise<{
    req: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
    version: string;
    autoStarted: boolean;
    backends?: BackendsHealth;
  }> => {
    const effectiveMode: BackendMode = mode ?? "auto";
    const readyTarget = opts.allowAutoStart
      ? target
      : { ...target, autoStart: false, autoStartDisabledReason: "This check never starts Herdr" };
    if (!hasMultiBackend) {
      const ready = await deps.ensureReady(readyTarget);
      return { req: targets(target.socketPath), version: ready.version, autoStarted: ready.autoStarted };
    }
    const useHerdrCore = effectiveMode === "auto" || effectiveMode === "herdr-core";
    const useRex = effectiveMode === "auto" || effectiveMode === "rex";
    const useTmux = effectiveMode === "auto" || effectiveMode === "tmux";
    const [herdrCoreClient, rexClient] = await Promise.all([
      useHerdrCore ? resolveHerdrCoreClient() : Promise.resolve(null),
      useRex ? resolveRexClient() : Promise.resolve(null),
    ]);
    const tmuxClient = useTmux ? (deps.tmuxClient ?? null) : null;
    const composite = createCompositeBackend({
      mode: effectiveMode,
      ...(deps.herdrCoreClient !== undefined ? { herdrCore: herdrCoreClient } : {}),
      ...(deps.rexClient !== undefined ? { rex: rexClient } : {}),
      tmux: tmuxClient,
    });
    const backends = await composite.checkHealth();
    const anyAvailable = Boolean(backends.herdrCore?.available) || Boolean(backends.rex?.available) || backends.tmux.available;
    if (!anyAvailable) {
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
      req: (method, params = {}) => composite.request(method, params),
      version: versionParts.join(" · ") || "available",
      autoStarted: false,
      backends,
    };
  };

  /** One sample of Herdr/tmux agent list for the state-change stamps. Never starts Herdr; a failed sample changes nothing. */
  const sampleStates = async (): Promise<void> => {
    try {
      const { target, backendMode } = await deps.readTarget();
      const { req } = await resolveActiveBackend(target, backendMode, { allowAutoStart: false });
      const agents = await listPaneTargets(req);
      const at = now();
      for (const agent of agents) stamper.observe(chatKey(target.herdrSession, agent.terminal_id), agent.agent_status, agent.state_change_seq, at);
      stamper.retain(new Set(agents.map((agent) => chatKey(target.herdrSession, agent.terminal_id))));
    } catch {
      // Backend is down or busy: keep the stamps; a restart shows up as a changed or reset sequence on the next good sample.
    }
  };
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  let sampling = false;
  const sampleOnce = async (): Promise<void> => {
    if (sampling) return;
    sampling = true;
    try { await sampleStates(); } finally { sampling = false; }
  };
  /** Starts the loop on first use and waits for its first sample, so the first overview already has first-sight stamps. */
  const ensureStatePoll = async (): Promise<void> => {
    if (!deps.statePollMs || pollTimer || stopped) return;
    pollTimer = setInterval(() => { void sampleOnce(); }, deps.statePollMs);
    pollTimer.unref?.();
    await sampleOnce();
  };

  interface AgentFacts {
    summary: TranscriptSummary;
    lastActivity: ReturnType<typeof pickLastActivity>;
  }
  /** Session-file facts for one agent; a missing or unreadable file is just "no facts". */
  const readFacts = async (agent: AgentInfo, chatAt: string | null, adapter: HarnessAdapter | undefined): Promise<AgentFacts> => {
    const session = agent.agent_session;
    let read = null;
    if (adapter && session) {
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
    return { summary, lastActivity: pickLastActivity({ transcriptAt, fileMtime: read?.mtime ?? null, chatAt }) };
  };

  /** Folders Herdr / herdr-core / tmux workspaces and agents are in on the configured target; empty when unavailable. */
  const herdrFolders = async (): Promise<string[]> => {
    try {
      const { target, backendMode } = await deps.readTarget();
      const req = hasMultiBackend
        ? (await resolveActiveBackend(target, backendMode, { allowAutoStart: false })).req
        : targets(target.socketPath);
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
    deps.findTmux ? deps.findTmux() : findOnPath("tmux", deps.env);
  const findHerdrCoreBinary = (): Promise<string | null> =>
    deps.findHerdrCore ? deps.findHerdrCore() : findOnPath("herdr-core", deps.env);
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
   * Runs `herdr terminal attach <id>`, `herdr-core attach <addr>`, or `tmux attach-session ...` without a shell, for a Paseo terminal.
   */
  const terminalAttachFor = async (
    target: HerdrTarget,
    terminalId: string,
    pane?: { workspaceId?: string; tabId?: string },
  ): Promise<{ command: string; args: string[] } | null> => {
    if (isHerdrCoreBackendId(terminalId)) return hcAttachSpec(terminalId);
    if (isRexBackendId(terminalId)) return null;
    if (isTmuxBackendId(terminalId)) return tmuxAttachSpec(terminalId, pane);
    const reaches = resolveSocketPath({ session: target.herdrSession ?? undefined, env: { ...(deps.env ?? process.env), HERDR_SOCKET_PATH: undefined, HERDR_SESSION: undefined } }) === target.socketPath;
    const herdrPath = reaches ? await (deps.findHerdr ?? (() => findOnPath("herdr", deps.env)))() : null;
    return herdrPath ? { command: herdrPath, args: terminalAttachArgs(target.herdrSession, terminalId) } : null;
  };

  /** Read-only detection: does each harness process have its input endpoint? (one process_info per agent) */
  const readInputReady = async (
    req: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
    agents: readonly AgentInfo[],
    reconciled: Map<string, ReconciledTerminal>,
    target: HerdrTarget,
    enabled: (adapterId: string) => boolean,
  ): Promise<Map<string, boolean | null>> =>
    new Map(await Promise.all(agents.map(async (agent): Promise<[string, boolean | null]> => {
      const adapter = ownerAdapter(reconciled, agent, target, resolver);
      if (!agent.agent || !adapter?.inputReachable || !enabled(adapter.id)) return [agent.terminal_id, null];
      try {
        const process = PaneProcessInfoResultSchema.parse(await req("pane.process_info", { pane_id: agent.pane_id })).process_info;
        const pid = process.foreground_process_group_id;
        return [agent.terminal_id, pid && adapter.isOccupant(process) ? await adapter.inputReachable(pid, { paneId: agent.pane_id, terminalId: agent.terminal_id }) : null];
      } catch {
        return [agent.terminal_id, null];
      }
    })));

  /**
   * The foreground program of each pane with no agent (one `pane.process_info` each, bounded). A pane Herdr can't read, or one
   * that answers too slowly, has no entry: the row then says "Terminal" instead of a program name.
   */
  const readPrograms = async (
    req: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
    plain: readonly AgentInfo[],
  ): Promise<Map<string, { name: string; isShell: boolean }>> => {
    const isShell = deps.harnesses.find((adapter) => adapter.shell)?.shell?.isShell;
    const entries = await Promise.all(plain.map(async (agent): Promise<[string, { name: string; isShell: boolean }] | null> => {
      const info = await withDeadline(
        req("pane.process_info", { pane_id: agent.pane_id }).then((reply) => PaneProcessInfoResultSchema.parse(reply).process_info, () => null),
        FACTS_DEADLINE_MS,
      );
      if (!info) return null;
      const leader = info.foreground_processes.find((candidate) => candidate.pid === info.foreground_process_group_id) ?? info.foreground_processes[0];
      const name = leader?.name?.replace(/^-/, "").trim();
      return name ? [agent.terminal_id, { name: name.slice(0, 80), isShell: Boolean(isShell?.({ name: leader!.name })) }] : null;
    }));
    return new Map(entries.filter((entry): entry is NonNullable<typeof entry> => entry !== null));
  };

  /** Whether a chat may type into a plain shell right now; an unreadable setting counts as closed. */
  const shellGateOpen = async (): Promise<boolean> => {
    try { return ((await deps.shellEpoch?.()) ?? null) !== null; } catch { return false; }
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

  server.handle(herdrTargetRpc, async () => {
    const { target, piEnabled, backendMode, enabled: enabledFor } = await deps.readTarget();
    const enabled = (adapterId: string) => enabledFor?.(adapterId) ?? true;
    return { target, piEnabled, enabledHarnesses: enabledMap(enabled), ...(backendMode ? { backendMode } : {}) };
  });

  // Only folders Herdr/tmux already uses are offered as known: Paseo's own workspaces are not Herdr's and never leak in here.
  server.handle(herdrFoldersSuggestRpc, async ({ query }) => {
    const known: FolderSuggestion[] = (await herdrFolders()).map((path) => ({ path, source: "herdr" as const }));
    return suggestFolders(query, home(), known);
  });

  server.handle(herdrOverviewRpc, async ({ noAutoStart }, { paseo }) => {
    const { target, piEnabled, backendMode, enabled: enabledFor } = await deps.readTarget();
    if (!noAutoStart) await ensureStatePoll();
    const enabled = (adapterId: string) => enabledFor?.(adapterId) ?? true;
    const [chatResult, backendResult] = await Promise.allSettled([
      herdrChats(paseo, deps.harnesses),
      resolveActiveBackend(target, backendMode, { allowAutoStart: !noAutoStart }),
    ]);
    const chats = chatResult.status === "fulfilled" ? chatResult.value : [];
    const chatError = chatResult.status === "rejected" ? errorMessage(chatResult.reason) : null;
    const [{ companion, companions }, paseoUsageGuard] = await Promise.all([readCompanions(), readUsageGuard()]);
    const enabledHarnesses = enabledMap(enabled);
    const unavailable = (error: unknown, backends?: BackendsHealth) => ({
      target, piEnabled, enabledHarnesses, connection: { status: "unavailable" as const, error: errorMessage(error) },
      companion, companions, paseoUsageGuard, ...(backends ? { backends } : {}), workspaces: [], chatError, shellInput: false,
    });
    if (backendResult.status === "rejected") {
      const err = backendResult.reason as Error & { backends?: BackendsHealth };
      return unavailable(err, err?.backends);
    }
    const active = backendResult.value;
    try {
      const socket = target.socketPath;
      // `herdr --session <name>` must reach this same socket, or the terminal would attach elsewhere.
      const herdrPath = resolveSocketPath({ session: target.herdrSession ?? undefined, env: { ...(deps.env ?? process.env), HERDR_SOCKET_PATH: undefined, HERDR_SESSION: undefined } }) === socket
        ? await (deps.findHerdr ?? (() => findOnPath("herdr", deps.env)))()
        : null;
      const [hcPath, tmuxPath] = await Promise.all([
        deps.herdrCoreClient ? findHerdrCoreBinary() : Promise.resolve(null),
        deps.tmuxClient ? findTmuxBinary() : Promise.resolve(null),
      ]);
      const [workspaces, tabs, panes, agents] = await Promise.all([
        active.req("workspace.list", {}).then((r) => WorkspaceListResultSchema.parse(r).workspaces),
        active.req("tab.list", {}).then((r) => TabListResultSchema.parse(r).tabs),
        active.req("pane.list", {}).then((r) => PaneListResultSchema.parse(r).panes),
        // Plain shells and other programs are listed too (`agent: null`); they carry no agent facts.
        listPaneTargets(active.req, { includeShells: true }),
      ]);
      const isPlain = (agent: AgentInfo) => !agent.agent;
      const programs = await readPrograms(active.req, agents.filter(isPlain));
      const shellInput = await shellGateOpen();
      const live = new Map(agents.map((agent) => [agent.terminal_id, agent]));
      const reconciled = reconcileChats(chats, live, target, resolver, await paneProcesses(chats, live, target, resolver, (method, params) => active.req(method, params)));
      if (!noAutoStart && deps.openSessions && reconciled.size > 0) {
        const ownerIds = [...reconciled.values()].map((entry) => entry.owner.agentId);
        void reconnectCandidates(paseo, ownerIds).catch(() => undefined);
      }
      const inputReady = await readInputReady(active.req, agents, reconciled, target, enabled);
      const facts = new Map(await Promise.all(agents.map(async (agent): Promise<[string, AgentFacts]> => {
        const owner = ownerAdapter(reconciled, agent, target, resolver);
        // A pane with no agent has no session file: nothing is read for it.
        const activeOwner = owner && enabled(owner.id) && !isPlain(agent) ? owner : undefined;
        return [agent.terminal_id, await readFacts(agent, reconciled.get(chatKey(target.herdrSession, agent.terminal_id))?.owner.lastActivityAt ?? null, activeOwner)];
      })));
      // Keep each stamp current with what Herdr says now (idempotent with the loop), so a change never leaves a gap before the next sample.
      if (deps.statePollMs) {
        const seen = now();
        for (const agent of agents) if (!isPlain(agent)) stamper.observe(chatKey(target.herdrSession, agent.terminal_id), agent.agent_status, agent.state_change_seq, seen);
      }
      const paneLabel = new Map(panes.map((pane) => [pane.pane_id, pane.label?.trim() || null]));
      // Pane numbers: Herdr's own when it sends one, else the 1-based position among the tab's panes in list order.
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
              const resolved = ownerAdapter(reconciled, agent, target, resolver);
              const adapter = resolved && enabled(resolved.id) ? resolved : undefined;
              const plain = isPlain(agent);
              const program = plain ? programs.get(agent.terminal_id) ?? null : null;
              const bound = reconciled.get(chatKey(target.herdrSession, agent.terminal_id));
              const fact = facts.get(agent.terminal_id)!;
              // A stamp counts only while it still matches the status and sequence Herdr reports now.
              const stamp = stamper.get(chatKey(target.herdrSession, agent.terminal_id));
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
                ...(hasMultiBackend ? { backend: backendKind } : {}),
                terminalId: agent.terminal_id,
                paneId: agent.pane_id,
                name: agent.name ?? null,
                title: agent.terminal_title_stripped ?? agent.title ?? agent.terminal_title ?? null,
                kind: agent.agent ?? null,
                // A plain pane has no harness; its provider is the shell-capable one, used only to chat with it as a shell.
                harness: plain ? null : adapter?.label ?? null,
                provider: adapter && (!plain || adapter.shell) ? `herdr-${adapter.id}` : null,
                status: plain ? "unknown" : agent.agent_status,
                cwd: agent.cwd ?? agent.foreground_cwd ?? null,
                paseoAgentId: bound?.owner.agentId ?? null,
                duplicateChatIds: bound?.duplicates.map((chat) => chat.agentId) ?? [],
                // `herdr agent attach` resolves names and pane ids, not terminal ids; a pane with no agent is attached by terminal id.
                attachCommand: isHc && hcArgs
                  ? ["herdr-core", ...hcArgs.map(shellQuoteArg)].join(" ")
                  : isRex && rexArgs
                    ? ["rex", ...rexArgs.map(shellQuoteArg)].join(" ")
                    : isTmux && tmuxArgs
                      ? ["tmux", ...tmuxArgs.map(shellQuoteArg)].join(" ")
                      : plain
                        ? terminalAttachCommand(target.herdrSession, agent.terminal_id)
                        : attachCommand(target.herdrSession, agent.name ?? agent.pane_id),
                attach: isHc
                  ? (hcPath && hcArgs ? { command: hcPath, args: hcArgs } : null)
                  : isRex
                    ? null
                    : isTmux
                      ? (tmuxPath && tmuxArgs ? { command: tmuxPath, args: tmuxArgs } : null)
                      : herdrPath
                        ? { command: herdrPath, args: plain ? terminalAttachArgs(target.herdrSession, agent.terminal_id) : attachArgs(target.herdrSession, agent.name ?? agent.pane_id) }
                        : null,
                inputReady: inputReady.get(agent.terminal_id) ?? null,
                canRestart: !plain && Boolean(adapter?.launch && adapter.resumeArgs && agent.agent_session),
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
              };
            }),
          }));
        return {
          ...(hasMultiBackend ? { backend: backendKindOfId(workspace.workspace_id) } : {}),
          workspaceId: workspace.workspace_id,
          number: workspace.number,
          label: workspace.label,
          focused: workspace.focused,
          cwd: firstPane?.cwd ?? firstPane?.foreground_cwd ?? null,
          status: workspace.agent_status,
          tabs: overviewTabs,
        };
      });
      return { target, piEnabled, enabledHarnesses, connection: { status: "connected" as const, version: active.version, autoStarted: active.autoStarted }, companion, companions, paseoUsageGuard, ...(active.backends ? { backends: active.backends } : {}), shellInput, workspaces: out, chatError, serverNow: new Date(now()).toISOString(), ...(deps.statePollMs ? { statePollMs: deps.statePollMs } : {}) };
    } catch (error) {
      return unavailable(error, active.backends);
    }
  });

  server.handle(herdrDiagnosticsRpc, async (_input, { paseo }) => {
    const { target, piEnabled, backendMode, enabled: enabledFor } = await deps.readTarget();
    const enabled = (adapterId: string) => enabledFor?.(adapterId) ?? true;
    const [{ companion, companions }, paseoUsageGuard] = await Promise.all([readCompanions(), readUsageGuard()]);
    let herdr: DiagnosticsInput["herdr"] = { connected: false, version: null, autoStarted: false, error: null };
    let backends: BackendsHealth | undefined;
    let agents: DiagnosticsInput["agents"] = [];
    try {
      const active = await resolveActiveBackend(target, backendMode, { allowAutoStart: true });
      backends = active.backends;
      herdr = active.backends
        ? active.backends.herdr
          ? { connected: active.backends.herdr.available, version: active.backends.herdr.version, autoStarted: active.backends.herdr.autoStarted, error: active.backends.herdr.error }
          : { connected: true, version: active.version, autoStarted: false, error: null }
        : { connected: true, version: active.version, autoStarted: active.autoStarted, error: null };
      const listed = await listPaneTargets(active.req);
      const chats = await herdrChats(paseo, deps.harnesses).catch((): HerdrChat[] => []);
      const live = new Map(listed.map((agent): [string, AgentInfo] => [agent.terminal_id, agent]));
      const reconciled = reconcileChats(chats, live, target, resolver, await paneProcesses(chats, live, target, resolver, (method, params) => active.req(method, params)));
      const inputReady = await readInputReady(active.req, listed, reconciled, target, enabled);
      agents = listed.map((agent) => ({ paneId: agent.pane_id, inputReady: inputReady.get(agent.terminal_id) ?? null }));
    } catch (error) {
      const err = error as Error & { backends?: BackendsHealth };
      if (err?.backends) backends = err.backends;
      herdr = { ...herdr, error: errorMessage(error) };
    }
    return buildDiagnostics({
      pluginVersion: PLUGIN_VERSION,
      target,
      piEnabled,
      enabledHarnesses: enabledMap(enabled),
      herdr,
      companion,
      companions,
      paseoUsageGuard,
      ...(backends ? { backends } : {}),
      agents,
      home: home(),
    });
  });

  server.handle(herdrDuplicatesArchiveRpc, async ({ terminalId, paneId, ownerId, ids }, { paseo }) => {
    const { target, backendMode } = await deps.readTarget();
    // A button tap must not spawn Herdr: an unreachable Herdr fails the call with its real reason.
    const active = await resolveActiveBackend(target, backendMode, { allowAutoStart: false });
    const agents = await listPaneTargets(active.req);
    let chats: HerdrChat[];
    try { chats = await herdrChats(paseo, deps.harnesses); }
    catch (error) { throw new Error(`Paseo's chat list is unavailable (${errorMessage(error)}), so the chats can't be checked.`); }
    const live = new Map(agents.map((candidate): [string, AgentInfo] => [candidate.terminal_id, candidate]));
    const reconciled = reconcileChats(chats, live, target, resolver, await paneProcesses(chats, live, target, resolver, (method, params) => active.req(method, params)));
    if (live.get(terminalId)?.pane_id !== paneId) return { skip: "agent-gone" as const, archived: [], failures: [] };
    const bound = reconciled.get(chatKey(target.herdrSession, terminalId));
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

  server.handle(herdrAgentRestartRpc, async ({ terminalId, paneId }, { paseo }) => {
    const { target, backendMode, enabled: enabledFor } = await deps.readTarget();
    const active = await resolveActiveBackend(target, backendMode, { allowAutoStart: true });
    const agents = await listPaneTargets(active.req);
    const agent = agents.find((candidate) => candidate.terminal_id === terminalId);
    if (!agent) throw new Error("The agent is no longer running in Herdr.");
    // Same routing as the overview row: the owner chat's adapter if one exists, else new-work routing.
    // Without the chat list the owner is unknown and `select` could pick a different adapter than the
    // overview offered, so a failed listing refuses the restart instead of guessing.
    let chats: HerdrChat[];
    try { chats = await herdrChats(paseo, deps.harnesses); }
    catch (error) { throw new Error(`Can't restart this agent: Paseo's chat list is unavailable (${errorMessage(error)}), so the adapter that owns it is unknown. Try again.`); }
    const live = new Map(agents.map((candidate): [string, AgentInfo] => [candidate.terminal_id, candidate]));
    const reconciled = reconcileChats(chats, live, target, resolver, await paneProcesses(chats, live, target, resolver, (method, params) => active.req(method, params)));
    const adapter = ownerAdapter(reconciled, agent, target, resolver);
    if (!adapter) throw new Error("The agent is no longer running in Herdr.");
    // The overview hides a disabled adapter's restart; a stale row or a direct call must not bypass that.
    if (!(enabledFor?.(adapter.id) ?? true)) throw new Error(`${adapter.label} is turned off in the Herdr plugin settings`);
    // An open chat on this agent stays read-only; the client binds a fresh chat and archives the old one.
    return (deps.restart ?? restartAgent)({ request: (method, params) => active.req(method, params) }, adapter, { terminalId, paneId });
  });

  const reloadPaseoAgent = async (paseo: PaseoApi, agentId: string): Promise<boolean> => {
    if (typeof paseo.agents?.ref !== "function") return false;
    const ref = paseo.agents.ref(agentId) as unknown as { reload?: () => Promise<unknown> };
    if (typeof ref?.reload !== "function") return false;
    await ref.reload();
    return true;
  };

  const reconnectCandidates = async (
    paseo: PaseoApi,
    candidateIds: readonly string[],
    initialSkipped: readonly string[] = [],
    options: { force?: boolean } = {},
  ): Promise<{ reconnected: string[]; skipped: string[] }> => {
    const reconnected: string[] = [];
    const skipped: string[] = [...initialSkipped];
    for (const id of candidateIds) {
      // Frozen (`outcome === "readonly"`) sessions remain in `openSessions` until closed/reloaded;
      // only skip when an active session is already open for this chat.
      const hasActiveSession = (deps.openSessions?.byAgentId(id) ?? []).some(
        (session) => session.state?.outcome !== "readonly",
      );
      if (stopped || hasActiveSession || reconnectInFlight.has(id)) {
        skipped.push(id);
        continue;
      }
      const last = reconnectLastAttempt.get(id);
      if (!options.force && last !== undefined && now() - last < reconnectCooldownMs) {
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

  server.handle(herdrChatReadyRpc, async ({ terminalId }) => {
    const { target } = await deps.readTarget();
    return { flushed: deps.boundSessions?.flushHistory(target.herdrSession, terminalId) ?? 0 };
  });

  server.handle(herdrChatReconnectRpc, async ({ agentId, force }, { paseo }) => {
    const { target, backendMode } = await deps.readTarget();
    let active: Awaited<ReturnType<typeof resolveActiveBackend>>;
    try {
      // Reconnect must never spawn Herdr on its own.
      active = await resolveActiveBackend(target, backendMode, { allowAutoStart: false });
    } catch {
      return { reconnected: [], skipped: agentId ? [agentId] : [] };
    }
    const [agents, chats] = await Promise.all([
      listPaneTargets(active.req, { includeShells: true }),
      herdrChats(paseo, deps.harnesses),
    ]);
    const live = new Map(agents.map((candidate): [string, AgentInfo] => [candidate.terminal_id, candidate]));
    const processes = await paneProcesses(chats, live, target, resolver, (method, params) => active.req(method, params));
    const reconciled = reconcileChats(chats, live, target, resolver, processes);
    if (agentId) {
      // `herdrChats` excludes archived (`archivedAt`) and non-`herdr-*` chats; never unarchive.
      const chat = chats.find((candidate) => candidate.agentId === agentId);
      if (!chat || !liveChat(chat, live, target, resolver, processes)) {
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

  server.handle(herdrChatAllowShellRpc, async ({ agentId, enabled }) => {
    const sessions = deps.openSessions?.byAgentId(agentId) ?? [];
    let epoch: number | null = null;
    if (enabled) {
      try { epoch = (await deps.shellEpoch?.()) ?? null; } catch (error) {
        throw new Error(`The Herdr plugin settings could not be read, so shell input was not turned on (${error instanceof Error ? error.message : String(error)}); try again.`);
      }
      if (epoch === null) throw new Error("Shell input is turned off in the Herdr plugin settings; turn on \"Allow shell input\" there first.");
    }
    if (sessions.length === 0) {
      if (enabled) throw new Error("This conversation is not open in the Herdr plugin; open it in Paseo first.");
      // Paseo owns the stored flag and the plugin cannot rewrite it, so remember the revocation; the next open of this agent id clears it.
      deps.openSessions?.revokeShell(agentId);
      // Never `applied: false` here: that reads as "nothing to stop". A conversation that is open but has no `PASEO_AGENT_ID` in its env cannot be reached by id, and keeps typing.
      throw new Error(`No open conversation in the Herdr plugin has Paseo agent id ${agentId}, so nothing was stopped now. If it is closed, it loses shell input when it is next opened; if it is open and still typing, turn off "Allow shell input" in the Herdr plugin settings.`);
    }
    if (enabled) deps.openSessions?.clearRevoked(agentId);
    let applied = false;
    for (const session of sessions) applied = session.setAllowShell(enabled, epoch ?? undefined).applied || applied;
    return { enabled, applied };
  });

  server.handle(herdrChatShellAcknowledgeRpc, async ({ agentId }) => {
    const sessions = deps.openSessions?.byAgentId(agentId) ?? [];
    if (sessions.length === 0) throw new Error("This conversation is not open in the Herdr plugin; open it in Paseo first.");
    let acknowledged = false;
    for (const session of sessions) acknowledged = session.acknowledgeShell() || acknowledged;
    return { acknowledged };
  });

  server.handle(herdrWorkspaceCreateRpc, async ({ cwd, label }) => {
    const real = await check(expandHome(cwd.trim(), home()));
    const { target, backendMode } = await deps.readTarget();
    const active = await resolveActiveBackend(target, backendMode, { allowAutoStart: true });
    const name = label || basename(real) || real;
    const created = WorkspaceCreatedResultSchema.parse(await active.req("workspace.create", { cwd: real, label: name, focus: false }));
    return {
      workspaceId: created.workspace.workspace_id, label: name, cwd: real,
      paneId: created.root_pane.pane_id, terminalId: created.root_pane.terminal_id, shellInput: await shellGateOpen(),
      attach: await terminalAttachFor(target, created.root_pane.terminal_id, { workspaceId: created.workspace.workspace_id, tabId: created.tab.tab_id }),
    };
  });

  server.handle(herdrPaneCreateRpc, async ({ workspaceId }) => {
    const { target, backendMode } = await deps.readTarget();
    const active = await resolveActiveBackend(target, backendMode, { allowAutoStart: true });
    // One new tab with one shell pane; no program is started in it. Without `cwd` Herdr roots it in the workspace.
    const created = TabCreatedResultSchema.parse(await active.req("tab.create", { workspace_id: workspaceId, focus: false }));
    return {
      workspaceId: created.tab.workspace_id,
      tabId: created.tab.tab_id,
      paneId: created.root_pane.pane_id,
      terminalId: created.root_pane.terminal_id,
      cwd: created.root_pane.cwd ?? created.root_pane.foreground_cwd ?? null,
      shellInput: await shellGateOpen(),
      attach: await terminalAttachFor(target, created.root_pane.terminal_id, { workspaceId: created.tab.workspace_id, tabId: created.tab.tab_id }),
    };
  });

  // Manual-only Antigravity quota refresh — strictly triggered by explicit user click, never polled.
  const agyQuotaCooldownMs = deps.agyQuotaCooldownMs ?? 60_000;
  let agyQuotaInFlight: Promise<QuotaSnapshot> | null = null;
  let lastAgyQuotaAttemptAt: number | null = null;

  const conciseQuotaError = (error: unknown): string => {
    const firstLine = errorMessage(error).split(/\r?\n/)[0]?.trim() || "Unknown error";
    const clipped = firstLine.length > 88 ? `${firstLine.slice(0, 87)}…` : firstLine;
    return `Refresh failed: ${clipped}`;
  };

  server.handle(herdrQuotaRefreshAgyRpc, async () => {
    console.log("[herdr-harness] herdr.quota.refresh-agy invoked");
    if (agyQuotaInFlight) return agyQuotaInFlight;
    const elapsed = lastAgyQuotaAttemptAt === null ? Infinity : now() - lastAgyQuotaAttemptAt;
    if (elapsed < agyQuotaCooldownMs) {
      const waitSec = Math.max(1, Math.ceil((agyQuotaCooldownMs - elapsed) / 1000));
      throw new Error(`Quota was refreshed recently; wait ${waitSec}s before refreshing again.`);
    }
    lastAgyQuotaAttemptAt = now();
    const run = (async (): Promise<QuotaSnapshot> => {
      try {
        const snapshot = await (deps.refreshAgyQuota ?? refreshAgyQuotaManual)({
          host: hostContext(),
          nowMs: now(),
        });
        for (const session of deps.openSessions?.all() ?? []) {
          if (session.adapter.quotaEmptyHint) {
            session.refreshQuotaMetrics(snapshot, { error: null });
          }
        }
        return snapshot;
      } catch (error) {
        const detail = errorMessage(error);
        console.error(`[herdr-harness] herdr.quota.refresh-agy failed: ${detail}`);
        const concise = conciseQuotaError(error);
        for (const session of deps.openSessions?.all() ?? []) {
          if (session.adapter.quotaEmptyHint) {
            session.refreshQuotaMetrics(null, { error: concise });
          }
        }
        throw error;
      } finally {
        agyQuotaInFlight = null;
      }
    })();
    agyQuotaInFlight = run;
    return run;
  });

  /** Stops the state-change loop (plugin shutdown). */
  return () => {
    stopped = true;
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = undefined;
  };
}
