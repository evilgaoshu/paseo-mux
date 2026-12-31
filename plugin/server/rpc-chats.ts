import { MUX_METADATA_KEY, MUX_METADATA_VERSION } from "../shared/contracts.js";
import type { InputMode } from "../shared/rpc.js";
import type { BackendRequestFn } from "./backend/pane-backend.js";
import { parseBinding, sameSession, sessionRefOf, type Binding } from "./binding.js";
import { type AgentInfo, type PaneProcessInfo, PaneProcessInfoResultSchema } from "./backend/protocol.js";
import type { OpenSessions } from "./bound-sessions.js";
import type { HarnessAdapter } from "./harness/types.js";
import { adapterAcceptsKind, type AdapterResolver } from "./harness/resolve.js";
import type { PaseoApi } from "./rpc-context.js";

function readMetadataOutcome(
  metadata: Record<string, unknown> | null | undefined,
  terminalId: string,
  harnessId: string,
): "active" | "readonly" | undefined {
  const mux = metadata?.[MUX_METADATA_KEY];
  if (typeof mux !== "object" || mux === null || Array.isArray(mux)) return undefined;
  const rec = mux as Record<string, unknown>;
  if (rec.version !== undefined && rec.version !== MUX_METADATA_VERSION) return undefined;
  if (rec.terminalId !== terminalId) return undefined;
  if (typeof rec.harness === "string" && rec.harness && rec.harness !== harnessId) return undefined;
  return rec.outcome === "active" || rec.outcome === "readonly" ? rec.outcome : undefined;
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
  /** The foreground process the chat was bound to, when the session had validated one. */
  occupant?: { pid: number; tty: string | null; instanceId?: string };
  /** Persisted binding/metadata outcome (`"readonly"` once frozen). */
  outcome?: "active" | "readonly";
  /** Whether Paseo marks this chat as requiring attention (used to detect `true -> false` seen transitions). */
  requiresAttention?: boolean;
}

type PaseoAgentEntry = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];

const adaptersByProvider = (harnesses: readonly HarnessAdapter[]): ReadonlyMap<string, HarnessAdapter> =>
  new Map(harnesses.map((adapter) => [`mux-${adapter.id}`, adapter]));

/** The mux chat behind one Paseo agent; null when it is archived, native, or has a foreign or corrupt binding. */
function muxChatOf(agent: PaseoAgentEntry, byProvider: ReadonlyMap<string, HarnessAdapter>): MuxChat | null {
  const adapter = byProvider.get(agent.provider);
  const persistence = adapter && !agent.archivedAt ? decodePluginPersistence(agent.persistence) : null;
  if (!adapter || !persistence) return null;
  try {
    const binding = parseBinding({ version: persistence.version, data: persistence.data as never }, adapter);
    const outcome = readMetadataOutcome(
      (agent as { metadata?: Record<string, unknown> | null }).metadata,
      binding.terminalId,
      adapter.id,
    );
    return {
      agentId: agent.id, terminalId: binding.terminalId, harness: adapter.label,
      harnessId: adapter.id, sessionRef: binding.sessionRef,
      title: agent.title ?? null, cwd: agent.cwd,
      lastActivityAt: activityTime(agent.lastUserMessageAt, agent.updatedAt),
      ...(binding.occupant
        ? { occupant: { pid: binding.occupant.pid, tty: binding.occupant.tty, instanceId: binding.occupant.instanceId } }
        : {}),
      ...(outcome ? { outcome } : {}),
      ...(typeof agent.requiresAttention === "boolean" ? { requiresAttention: agent.requiresAttention } : {}),
    };
  } catch {
    // Foreign or corrupt persistence: ignore.
    return null;
  }
}

/** One chat read by id (no list scan); null when it is archived or not a mux chat. Throws when Paseo can't answer. */
export async function readMuxChat(paseo: PaseoApi, harnesses: readonly HarnessAdapter[], agentId: string): Promise<MuxChat | null> {
  const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
  return agent ? muxChatOf(agent, adaptersByProvider(harnesses)) : null;
}

/** Every unarchived Paseo chat owned by one of the registered harness providers. */
export async function muxChats(
  paseo: PaseoApi,
  harnesses: readonly HarnessAdapter[],
  options?: { signal?: AbortSignal },
): Promise<MuxChat[]> {
  // Keyed by agent id: a list whose order shifts between pages can return one chat twice; the newest copy wins.
  const chats = new Map<string, MuxChat>();
  const byProvider = adaptersByProvider(harnesses);
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    if (options?.signal?.aborted) break;
    const result = await paseo.agents.list({ page: { limit: 200, ...(cursor ? { cursor } : {}) } });
    if (options?.signal?.aborted) break;
    for (const { agent } of result.entries) {
      const chat = muxChatOf(agent, byProvider);
      if (chat) keepNewest(chats, chat);
    }
    if (!result.pageInfo.hasMore || !result.pageInfo.nextCursor) break;
    cursor = result.pageInfo.nextCursor;
  }
  return [...chats.values()];
}

const timestamp = (iso: string) => Date.parse(iso) || 0;

/** Adds `chat`, keeping the newest copy of one that is already there. */
export function keepNewest(chats: Map<string, MuxChat>, chat: MuxChat): void {
  const seen = chats.get(chat.agentId);
  if (!seen || timestamp(chat.lastActivityAt) > timestamp(seen.lastActivityAt)) chats.set(chat.agentId, chat);
}
const newestFirst = (a: MuxChat, b: MuxChat) => timestamp(b.lastActivityAt) - timestamp(a.lastActivityAt) || a.agentId.localeCompare(b.agentId);

/** Activity includes a reply arriving after the user's last message. */
function activityTime(userMessageAt: string | null | undefined, updatedAt: string): string {
  return userMessageAt && timestamp(userMessageAt) > timestamp(updatedAt) ? userMessageAt : updatedAt;
}

/** The foreground process of terminals hosting a chat that bound a process; `null` when the backend could not say. */
export type PaneProcesses = ReadonlyMap<string, PaneProcessInfo | null>;


/**
 * Reads one cached `pane.process_info` per live terminal that hosts a chat with a validated occupant,
 * so liveness checks detect foreground process replacement (including `--resume` with the same ref)
 * without touching terminals that never validated a process.
 */
export async function paneProcesses(
  chats: readonly MuxChat[],
  agents: ReadonlyMap<string, AgentInfo>,
  resolver: AdapterResolver,
  read: BackendRequestFn,
  options?: { signal?: AbortSignal },
): Promise<PaneProcesses> {
  if (options?.signal?.aborted) return new Map();
  const panes = new Map<string, AgentInfo>();
  for (const chat of chats) {
    if (chat.outcome === "readonly") continue;
    const agent = agents.get(chat.terminalId);
    const adapter = resolver.byId(chat.harnessId);
    if (agent && adapter && chat.occupant) {
      panes.set(chat.terminalId, agent);
    }
  }
  const reqOptions = options?.signal ? { signal: options.signal } : undefined;
  return new Map(await Promise.all([...panes].map(async ([terminalId, agent]): Promise<[string, PaneProcessInfo | null]> => {
    try {
      const raw = reqOptions
        ? await read("pane.process_info", { pane_id: agent.pane_id, cached: true }, reqOptions)
        : await read("pane.process_info", { pane_id: agent.pane_id, cached: true });
      const { process_info: info } = PaneProcessInfoResultSchema.parse(raw);
      // An alias answer (the backend resolved a moved pane id) is not evidence about this terminal.
      return [terminalId, info.pane_id === agent.pane_id ? info : null];
    } catch {
      return [terminalId, null];
    }
  })));
}

/** The same replacement test the session applies on validation: not the harness, another pid, or another known tty. */
export function occupantReplaced(adapter: HarnessAdapter, occupant: NonNullable<MuxChat["occupant"]>, info: PaneProcessInfo): boolean {
  if (info.foreground_unknown) return false;
  const pid = info.foreground_process_group_id;
  const nextTty = info.tty?.trim() || null;
  const ttyChanged = occupant.tty !== null && nextTty !== null && occupant.tty !== nextTty;
  return !pid || !adapter.isOccupant(info) || pid !== occupant.pid || ttyChanged;
}

export interface LiveChatOptions {
  /** Live in-memory open sessions; authoritative over persisted metadata so freezes drop ownership immediately. */
  openSessions?: Pick<OpenSessions, "byAgentId">;
  /** Live per-terminal input modes (from `readInputReady`), used to drop unopened bindings that cannot match the current mode. */
  inputModes?: ReadonlyMap<string, InputMode | null>;
}

/** A terminal can host a new native conversation after /new or after a freeze; keep frozen/older chats separate. */
export function liveChat(
  chat: MuxChat,
  agents: ReadonlyMap<string, AgentInfo>,
  resolver: AdapterResolver,
  processes?: PaneProcesses,
  options?: LiveChatOptions,
): AgentInfo | undefined {
  const open = options?.openSessions?.byAgentId(chat.agentId);
  const hasActiveOpen = Boolean(open?.some((session) => session.state?.outcome === "active"));
  if (open && open.length > 0) {
    // Open session state is authoritative: a frozen open chat never owns its pane, even before metadata mirrors.
    if (!hasActiveOpen) return undefined;
  } else if (chat.outcome === "readonly") {
    return undefined;
  }
  const agent = agents.get(chat.terminalId);
  if (!agent) return undefined;
  const adapter = resolver.byId(chat.harnessId);
  if (!adapter || !adapterAcceptsKind(adapter, agent.agent)) return undefined;
  const awaitingLazyRef =
    adapter.sessionRefTiming === "lazy" && chat.sessionRef === null;
  if (!awaitingLazyRef && (!chat.sessionRef || !sameSession(adapter, chat.sessionRef, sessionRefOf(agent)))) return undefined;
  // When no open active session holds the pane claim, drop bindings whose foreground process was replaced
  // or whose recorded input identity cannot match the live input mode. (An active open session is reconciled
  // with uncached validation before releasing `paneClaims`, so a stale cached snapshot never drops a live owner.)
  if (!hasActiveOpen) {
    const info = chat.occupant ? processes?.get(chat.terminalId) : null;
    if (info && chat.occupant && occupantReplaced(adapter, chat.occupant, info)) return undefined;
    if (chat.occupant?.instanceId && adapter.isOccupantInputModeCompatible) {
      const inputMode = options?.inputModes?.get(chat.terminalId);
      if (inputMode && !adapter.isOccupantInputModeCompatible(chat.occupant.instanceId, inputMode)) return undefined;
    }
  }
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
 * Chats that are frozen or no longer live (an older native conversation after /new) stay separate.
 */
export function reconcileChats(
  chats: MuxChat[],
  live: ReadonlyMap<string, AgentInfo>,
  resolver: AdapterResolver,
  processes?: PaneProcesses,
  options?: LiveChatOptions,
): Map<string, ReconciledTerminal> {
  const out = new Map<string, ReconciledTerminal>();
  for (const chat of chats.filter((chat) => liveChat(chat, live, resolver, processes, options)).sort(newestFirst)) {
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
export function ownerAdapter(
  reconciled: Map<string, ReconciledTerminal>,
  agent: AgentInfo,
  resolver: AdapterResolver,
): HarnessAdapter | undefined {
  const owner = reconciled.get(agent.terminal_id)?.owner;
  return ((owner && resolver.byId(owner.harnessId)) ?? resolver.select(agent.agent)) ?? undefined;
}
