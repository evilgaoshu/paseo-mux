import type { BackendRequestFn } from "./backend/pane-backend.js";
import { parseBinding, sameRef, sessionRefOf, type Binding } from "./binding.js";
import { type AgentInfo, type PaneProcessInfo, PaneProcessInfoResultSchema } from "./backend/protocol.js";
import type { HarnessAdapter } from "./harness/types.js";
import { adapterAcceptsKind, type AdapterResolver } from "./harness/resolve.js";
import type { PaseoApi } from "./rpc-context.js";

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
export async function muxChats(
  paseo: PaseoApi,
  harnesses: readonly HarnessAdapter[],
  options?: { signal?: AbortSignal },
): Promise<MuxChat[]> {
  // Keyed by agent id: a list whose order shifts between pages can return one chat twice; the newest copy wins.
  const chats = new Map<string, MuxChat>();
  const byProvider = new Map(harnesses.map((adapter) => [`mux-${adapter.id}`, adapter]));
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    if (options?.signal?.aborted) break;
    const result = await paseo.agents.list({ page: { limit: 200, ...(cursor ? { cursor } : {}) } });
    if (options?.signal?.aborted) break;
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
export type PaneProcesses = ReadonlyMap<string, PaneProcessInfo | null>;


/**
 * Pane-mode bindings carry no native session ref, so the persisted occupant is the only evidence that the
 * agent in the terminal is still the one the chat was bound to. Reads one `pane.process_info` per such
 * terminal; a terminal nobody bound a process to costs nothing.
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
    const agent = agents.get(chat.terminalId);
    const adapter = resolver.byId(chat.harnessId);
    const needsOccupantCheck =
      adapter?.binding === "pane" ||
      (adapter?.binding === "native-ref" && adapter.sessionRefTiming === "lazy" && chat.sessionRef === null);
    if (agent && chat.occupant && needsOccupantCheck) {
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
function occupantReplaced(adapter: HarnessAdapter, occupant: NonNullable<MuxChat["occupant"]>, info: PaneProcessInfo): boolean {
  if (info.foreground_unknown) return false;
  const pid = info.foreground_process_group_id;
  const nextTty = info.tty?.trim() || null;
  const ttyChanged = occupant.tty !== null && nextTty !== null && occupant.tty !== nextTty;
  return !pid || !adapter.isOccupant(info) || pid !== occupant.pid || ttyChanged;
}

/** A terminal can host a new native conversation after /new; keep its older chats separate. */
export function liveChat(chat: MuxChat, agents: ReadonlyMap<string, AgentInfo>, resolver: AdapterResolver, processes?: PaneProcesses): AgentInfo | undefined {
  const agent = agents.get(chat.terminalId);
  if (!agent) return undefined;
  // An existing binding keeps its adapter even after the pane is later detected as another
  // kind; a pane-mode binding additionally does not pin a native session ref.
  const adapter = resolver.byId(chat.harnessId);
  if (!adapter || !adapterAcceptsKind(adapter, agent.agent)) return undefined;
  const awaitingLazyRef =
    adapter.binding === "native-ref" && adapter.sessionRefTiming === "lazy" && chat.sessionRef === null;
  if (adapter.binding === "native-ref" && !awaitingLazyRef && (!chat.sessionRef || !sameRef(chat.sessionRef, sessionRefOf(agent)))) return undefined;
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
export function ownerAdapter(
  reconciled: Map<string, ReconciledTerminal>,
  agent: AgentInfo,
  resolver: AdapterResolver,
): HarnessAdapter | undefined {
  const owner = reconciled.get(agent.terminal_id)?.owner;
  return ((owner && resolver.byId(owner.harnessId)) ?? resolver.select(agent.agent)) ?? undefined;
}
