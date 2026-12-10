import { MUX_METADATA_KEY, MUX_METADATA_VERSION } from "./contracts.js";

const SAFE_HC_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * The remote host/machine a pane or workspace runs on, or null for a local pane or another backend:
 * - `herdr-core`: `hc:<machine>/<addr>` -> `<machine>` (local terminals are bare `hc:<addr>`).
 * - `rex`: `rex:<host>/<typed-id>` (e.g. `rex:yue@100.112.26.64/block:<uuid>`) -> `<host>` (local blocks are `rex:block:<uuid>`).
 *
 * Shared so the screen and the daemon agree on which panes are remote.
 */
export function remoteHostOf(terminalId: string): string | null {
  let raw: string;
  if (terminalId.startsWith("hc:")) {
    raw = terminalId.slice(3);
  } else if (terminalId.startsWith("rex:")) {
    raw = terminalId.slice(4);
  } else {
    return null;
  }
  const slash = raw.indexOf("/");
  if (slash <= 0 || slash === raw.length - 1 || raw.indexOf("/", slash + 1) !== -1) return null;
  return raw.slice(0, slash);
}

/**
 * Restore a remote `herdr-core` terminal or pane ID (`hc:<machine>/<addr>`) to its local ID on `<machine>` (`hc:<addr>`).
 *
 * `herdr-core` uses the same `hc:<machine>/<addr>` format for both `terminalId` and `paneId`.
 * Returns `null` for Rex (`rex:...`), tmux (`tmux:...`), local `herdr-core` (`hc:<addr>`), workspace/tab IDs, or malformed IDs.
 */
export function localTerminalIdOnRemote(id: string): string | null {
  if (typeof id !== "string" || !id.startsWith("hc:")) return null;
  const raw = id.slice(3);
  if (raw.length === 0 || raw.length > 130 || raw.includes("..")) return null;
  const slash = raw.indexOf("/");
  if (slash <= 0 || slash === raw.length - 1 || raw.indexOf("/", slash + 1) !== -1) return null;
  const machine = raw.slice(0, slash);
  const addr = raw.slice(slash + 1);
  if (!SAFE_HC_SEGMENT_RE.test(machine) || !SAFE_HC_SEGMENT_RE.test(addr)) return null;
  return `hc:${addr}`;
}

export type RemoteHostConnectionStatus = "idle" | "connecting" | "online" | "offline" | "error";

/** Structural match for `PluginHostSummary` from `@getpaseo/plugin/client`. */
export interface RemoteHostSummary {
  readonly serverId: string;
  readonly label: string;
  readonly status: RemoteHostConnectionStatus;
}

export type RemoteHostResolution<H extends RemoteHostSummary = RemoteHostSummary> =
  | { status: "matched"; host: H }
  | { status: "offline"; host: H }
  | { status: "unmatched" | "ambiguous" };

/**
 * Deterministically resolve a remote `herdr-core` `<machine>` name against configured Paseo hosts:
 * 1. Exclude the current host (`currentServerId` when provided).
 * 2. Exact match on `label` first; only when 0 non-self hosts match `label`, exact match on `serverId`.
 * 3. Never guess when >1 non-self hosts match (`"ambiguous"`) or when the single match is not `"online"` (`"offline"`).
 */
export function resolveRemoteHost<H extends RemoteHostSummary = RemoteHostSummary>(
  machine: string,
  hosts: readonly H[],
  currentServerId?: string | null,
): RemoteHostResolution<H> {
  if (!machine) return { status: "unmatched" };
  const candidates = currentServerId ? hosts.filter((host) => host.serverId !== currentServerId) : hosts;
  const byLabel = candidates.filter((host) => host.label === machine);
  const matches = byLabel.length > 0 ? byLabel : candidates.filter((host) => host.serverId === machine);
  if (matches.length === 0) return { status: "unmatched" };
  if (matches.length > 1) return { status: "ambiguous" };
  const host = matches[0]!;
  return host.status === "online" ? { status: "matched", host } : { status: "offline", host };
}

/** Return the uniquely matched online non-self Paseo host for `machine`, or `null` when unmatched, ambiguous, or offline. */
export function matchRemoteHost<H extends RemoteHostSummary = RemoteHostSummary>(
  machine: string,
  hosts: readonly H[],
  currentServerId?: string | null,
): H | null {
  const resolved = resolveRemoteHost(machine, hosts, currentServerId);
  return resolved.status === "matched" ? resolved.host : null;
}

/** Structural subset of a Paseo agent snapshot read from `agents.list().entries`. */
export interface RemoteAgentSnapshot {
  readonly id: string;
  readonly archivedAt?: string | null;
  readonly updatedAt?: string | null;
  readonly lastUserMessageAt?: string | null;
  readonly createdAt?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}

export type RemoteAgentListEntry = { readonly agent: RemoteAgentSnapshot } | RemoteAgentSnapshot;

function unwrapAgentEntry(entry: RemoteAgentListEntry): RemoteAgentSnapshot | null {
  if (typeof entry !== "object" || entry === null) return null;
  if ("agent" in entry && typeof entry.agent === "object" && entry.agent !== null) {
    return entry.agent;
  }
  return entry as RemoteAgentSnapshot;
}

function agentActivityMs(agent: RemoteAgentSnapshot): number {
  const updated = agent.updatedAt ? Date.parse(agent.updatedAt) || 0 : 0;
  const user = agent.lastUserMessageAt ? Date.parse(agent.lastUserMessageAt) || 0 : 0;
  if (updated > 0 || user > 0) return Math.max(updated, user);
  return agent.createdAt ? Date.parse(agent.createdAt) || 0 : 0;
}

function activeMuxTerminalId(metadata: RemoteAgentSnapshot["metadata"]): string | null {
  if (!metadata || typeof metadata !== "object") return null;
  const mux = metadata[MUX_METADATA_KEY];
  if (!mux || typeof mux !== "object" || Array.isArray(mux)) return null;
  const record = mux as Record<string, unknown>;
  if ("version" in record && record.version !== undefined && record.version !== MUX_METADATA_VERSION) return null;
  if ("outcome" in record && record.outcome !== undefined && record.outcome !== "active") return null;
  return typeof record.terminalId === "string" && record.terminalId.length > 0 ? record.terminalId : null;
}

/**
 * Build a `localTerminalId -> agentId` lookup from a remote Paseo host's `agents.list` entries using `metadata.mux.terminalId`.
 *
 * - Deduplicates repeated `agent.id` entries across paginated results (newest snapshot wins).
 * - Excludes archived chats (`archivedAt` truthy) and frozen chats (`metadata.mux.outcome === "readonly"`).
 * - Selects the primary chat per `terminalId` using the same newest-activity + `agentId.localeCompare` tie-breaker as `server/rpc.ts`.
 */
export function remoteBoundIndex(entries: readonly RemoteAgentListEntry[]): ReadonlyMap<string, string> {
  const byId = new Map<string, { agent: RemoteAgentSnapshot; activityMs: number }>();
  for (const entry of entries) {
    const agent = unwrapAgentEntry(entry);
    if (!agent || typeof agent.id !== "string" || !agent.id) continue;
    const activityMs = agentActivityMs(agent);
    const prev = byId.get(agent.id);
    if (!prev || activityMs >= prev.activityMs) {
      byId.set(agent.id, { agent, activityMs });
    }
  }

  const bestByTerminal = new Map<string, { agentId: string; activityMs: number }>();
  for (const { agent, activityMs } of byId.values()) {
    if (agent.archivedAt) continue;
    const terminalId = activeMuxTerminalId(agent.metadata);
    if (!terminalId) continue;
    const best = bestByTerminal.get(terminalId);
    if (
      !best ||
      activityMs > best.activityMs ||
      (activityMs === best.activityMs && agent.id.localeCompare(best.agentId) < 0)
    ) {
      bestByTerminal.set(terminalId, { agentId: agent.id, activityMs });
    }
  }

  const out = new Map<string, string>();
  for (const [terminalId, { agentId }] of bestByTerminal) {
    out.set(terminalId, agentId);
  }
  return out;
}

export interface RemoteProviderEntry {
  readonly provider: string;
  readonly available?: boolean;
}

/** Extract the set of `mux-*` provider IDs registered on a remote Paseo host from `providers.listAvailable().providers`. */
export function remoteMuxProviders(entries: readonly RemoteProviderEntry[]): ReadonlySet<string> {
  const out = new Set<string>();
  for (const entry of entries) {
    if (typeof entry?.provider === "string" && entry.provider.startsWith("mux-")) {
      out.add(entry.provider);
    }
  }
  return out;
}
