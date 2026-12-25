import { MUX_METADATA_KEY, MUX_METADATA_VERSION } from "./contracts.js";
import { RETIRED_PROVIDER_ID } from "./persisted-names.js";

const SAFE_HC_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_REX_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._@:-]{0,127}$/;
const SAFE_REX_PART_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * The remote host/machine a pane, tab, or workspace runs on, or null for a local ID or another backend:
 * - `herdr-core`: `hc:<machine>/<addr>`, `hc:<machine>/ws:<space>`, or `hc:<machine>/tab:<space>:<tab>` -> `<machine>`
 *   (local IDs are `hc:<addr>`, `hc:ws:<space>`, `hc:tab:<space>:<tab>`).
 * - `rex`: `rex:<host>/<typed-id>` (e.g. `rex:yue@100.112.26.64/block:<uuid>`) -> `<host>` (local blocks are `rex:block:<uuid>`).
 *
 * Shared so the screen and the daemon agree on which panes and workspaces are remote.
 */
export function remoteHostOf(terminalId: string): string | null {
  let raw: string;
  if (terminalId.startsWith("hc:")) {
    raw = terminalId.slice(3);
    if (raw.startsWith("ws:") || raw.startsWith("tab:")) return null;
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
 * Restore a remote terminal or pane ID to its local ID on the target machine:
 * - `herdr-core`: `hc:<machine>/<addr>` -> `hc:<addr>`
 * - `rex`: `rex:<host>/block:<uuid>` -> `rex:block:<uuid>`
 *
 * Both backends use the same format for `terminalId` and `paneId`.
 * Returns `null` for local IDs (`hc:<addr>`, `rex:block:<uuid>`), tmux (`tmux:...`), workspace/tab/session/window IDs,
 * or malformed IDs.
 */
export function localTerminalIdOnRemote(id: string): string | null {
  if (typeof id !== "string") return null;
  if (id.startsWith("hc:")) {
    const raw = id.slice(3);
    if (raw.length === 0 || raw.length > 130 || raw.includes("..")) return null;
    const slash = raw.indexOf("/");
    if (slash <= 0 || slash === raw.length - 1 || raw.indexOf("/", slash + 1) !== -1) return null;
    const machine = raw.slice(0, slash);
    const addr = raw.slice(slash + 1);
    if (!SAFE_HC_SEGMENT_RE.test(machine) || !SAFE_HC_SEGMENT_RE.test(addr)) return null;
    return `hc:${addr}`;
  }
  if (id.startsWith("rex:")) {
    const raw = id.slice(4);
    const slash = raw.indexOf("/");
    if (slash <= 0 || slash === raw.length - 1 || raw.indexOf("/", slash + 1) !== -1) return null;
    const host = raw.slice(0, slash);
    const rest = raw.slice(slash + 1);
    if (host.includes("..") || !SAFE_REX_HOST_RE.test(host)) return null;
    if (!rest.startsWith("block:")) return null;
    const uuid = rest.slice("block:".length);
    if (uuid.includes("..") || !SAFE_REX_PART_RE.test(uuid)) return null;
    return `rex:${rest}`;
  }
  return null;
}

/**
 * Build the remote-prefixed terminal ID that another host's backend uses for `localTerminalId` on `machine`:
 * - `herdr-core`: `("homelab", "hc:t3")` -> `"hc:homelab/t3"`
 * - `rex`: `("yue@100.112.26.64", "rex:block:<uuid>")` -> `"rex:yue@100.112.26.64/block:<uuid>"`
 *
 * Inverse of {@link localTerminalIdOnRemote}. Returns `null` for `tmux`, already-remote IDs, or unsafe segments.
 */
export function remoteTerminalIdFor(machine: string, localTerminalId: string): string | null {
  if (typeof machine !== "string" || typeof localTerminalId !== "string") return null;
  if (!machine || machine.includes("/") || machine.includes("..")) return null;
  if (localTerminalId.startsWith("hc:")) {
    const addr = localTerminalId.slice(3);
    if (!addr || addr.includes("/") || addr.includes("..")) return null;
    if (!SAFE_HC_SEGMENT_RE.test(machine) || !SAFE_HC_SEGMENT_RE.test(addr)) return null;
    const combined = `${machine}/${addr}`;
    if (combined.length > 130) return null;
    return `hc:${combined}`;
  }
  if (localTerminalId.startsWith("rex:")) {
    const rest = localTerminalId.slice(4);
    if (!rest.startsWith("block:") || rest.includes("/")) return null;
    const uuid = rest.slice("block:".length);
    if (!uuid || uuid.includes("..") || !SAFE_REX_HOST_RE.test(machine) || !SAFE_REX_PART_RE.test(uuid)) return null;
    return `rex:${machine}/${rest}`;
  }
  return null;
}

export type RemoteHostConnectionStatus = "idle" | "connecting" | "online" | "offline" | "error";

/** Structural match for `PluginHostSummary` from `@getpaseo/plugin/client`. */
export interface RemoteHostSummary {
  readonly serverId: string;
  readonly label: string;
  readonly status: RemoteHostConnectionStatus;
}

/** Explicit backend machine name -> Paseo host `serverId` overrides (case-sensitive keys). */
export type RemoteHostAliases = Readonly<Record<string, string>>;

const FORBIDDEN_ALIAS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Normalize a persisted or user-supplied remote host alias map:
 * drops empty/whitespace entries and prototype-pollution keys, trims keys/values while preserving exact case,
 * and emits keys in sorted order for stable comparisons and serialization.
 */
export function normalizeRemoteHostAliases(
  aliases?: Readonly<Record<string, string>> | null,
): Record<string, string> {
  if (!aliases || typeof aliases !== "object") return {};
  const out: Record<string, string> = {};
  for (const key of Object.keys(aliases).sort()) {
    if (!Object.hasOwn(aliases, key)) continue;
    const machine = key.trim();
    if (!machine || FORBIDDEN_ALIAS_KEYS.has(machine)) continue;
    const rawTarget = aliases[key];
    const serverId = typeof rawTarget === "string" ? rawTarget.trim() : "";
    if (!serverId) continue;
    out[machine] = serverId;
  }
  return out;
}

/** Exact, case-sensitive lookup of a configured remote host alias (`serverId`) for `machine`, or `null` when absent. */
export function configuredRemoteHostAlias(
  machine: string,
  aliases?: RemoteHostAliases | null,
): string | null {
  if (!machine || FORBIDDEN_ALIAS_KEYS.has(machine) || !aliases || typeof aliases !== "object") return null;
  if (!Object.hasOwn(aliases, machine)) return null;
  const raw = aliases[machine];
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed : null;
}

/** Configured Paseo hosts eligible as remote alias targets: excludes the current host and deduplicates by `serverId`. */
export function filterAliasTargetHosts<H extends RemoteHostSummary>(
  hosts: readonly H[],
  currentServerId?: string | null,
): H[] {
  const seen = new Set<string>();
  const out: H[] = [];
  for (const host of hosts) {
    if (!host.serverId) continue;
    if (currentServerId && host.serverId === currentServerId) continue;
    if (seen.has(host.serverId)) continue;
    seen.add(host.serverId);
    out.push(host);
  }
  return out;
}

export type RemoteHostAliasValidation =
  | { readonly ok: true; readonly machine: string; readonly serverId: string }
  | { readonly ok: false; readonly error: string };

/** Validate a user-initiated `machine -> serverId` alias before persisting it. */
export function validateRemoteHostAlias(
  machine: string,
  serverId: string,
  hosts: readonly RemoteHostSummary[],
  currentServerId?: string | null,
): RemoteHostAliasValidation {
  const trimmedMachine = typeof machine === "string" ? machine.trim() : "";
  if (!trimmedMachine || FORBIDDEN_ALIAS_KEYS.has(trimmedMachine)) {
    return { ok: false, error: "Enter a remote machine name." };
  }
  const trimmedServerId = typeof serverId === "string" ? serverId.trim() : "";
  if (!trimmedServerId) {
    return { ok: false, error: "Select a Paseo host." };
  }
  if (currentServerId && trimmedServerId === currentServerId) {
    return { ok: false, error: "Cannot map a remote machine to the current host." };
  }
  const target = hosts.find((host) => host.serverId === trimmedServerId);
  if (!target) {
    return { ok: false, error: "Selected Paseo host is not configured." };
  }
  return { ok: true, machine: trimmedMachine, serverId: trimmedServerId };
}

/** Readable label for a Paseo host option in pickers/settings, including `serverId` and non-online status. */
export function formatRemoteHostOptionLabel(
  host: RemoteHostSummary,
  hosts?: readonly RemoteHostSummary[],
): string {
  const label = host.label.trim() || host.serverId;
  const duplicateLabel = Boolean(
    hosts?.some((other) => other.serverId !== host.serverId && (other.label.trim() || other.serverId) === label),
  );
  const base = duplicateLabel || label !== host.serverId ? `${label} (${host.serverId})` : label;
  if (host.status === "online") return base;
  const statusDetail =
    host.status === "connecting"
      ? "connecting"
      : host.status === "error"
        ? "unreachable"
        : host.status;
  return `${base} · ${statusDetail}`;
}

export type RemoteHostResolution<H extends RemoteHostSummary = RemoteHostSummary> =
  | { status: "matched"; host: H }
  | { status: "offline"; host: H }
  | { status: "unmatched" | "ambiguous" };

/**
 * Deterministically resolve a remote `herdr-core` / `Rex` `<machine>` name against configured Paseo hosts:
 * 1. Exclude the current host (`currentServerId` when provided).
 * 2. Explicit user-configured alias (`aliases[machine]` -> `serverId`, case-sensitive) takes precedence first:
 *    - An alias pointing to `currentServerId` or a host not in `hosts` returns `"unmatched"` (never falls back to
 *      guessing or exact label matching).
 *    - A matching configured host that is not `"online"` returns `"offline"`.
 * 3. Otherwise, exact, case-sensitive match on `label` or `serverId`. A host whose `label` and `serverId` both equal
 *    `machine` is one match, not two.
 * 4. Never guess when >1 non-self hosts match (`"ambiguous"`). This includes one host's `label` colliding with another
 *    host's `serverId`: neither side wins, so a pane is never silently routed to the wrong host.
 * 5. A single match that is not `"online"` is `"offline"`.
 */
export function resolveRemoteHost<H extends RemoteHostSummary = RemoteHostSummary>(
  machine: string,
  hosts: readonly H[],
  currentServerId?: string | null,
  aliases?: RemoteHostAliases | null,
): RemoteHostResolution<H> {
  if (!machine) return { status: "unmatched" };
  const candidates = currentServerId ? hosts.filter((host) => host.serverId !== currentServerId) : hosts;
  const aliasedServerId = configuredRemoteHostAlias(machine, aliases);
  if (aliasedServerId !== null) {
    if (currentServerId && aliasedServerId === currentServerId) return { status: "unmatched" };
    const aliasMatches = candidates.filter((host) => host.serverId === aliasedServerId);
    if (aliasMatches.length === 0) return { status: "unmatched" };
    if (aliasMatches.length > 1) return { status: "ambiguous" };
    const host = aliasMatches[0]!;
    return host.status === "online" ? { status: "matched", host } : { status: "offline", host };
  }
  const matches = candidates.filter((host) => host.label === machine || host.serverId === machine);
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
  aliases?: RemoteHostAliases | null,
): H | null {
  const resolved = resolveRemoteHost(machine, hosts, currentServerId, aliases);
  return resolved.status === "matched" ? resolved.host : null;
}

/** Structural subset of a Paseo agent snapshot read from `agents.list().entries`. */
export interface RemoteAgentSnapshot {
  readonly id: string;
  /** Paseo provider id, e.g. `mux-claude`. */
  readonly provider?: string | null;
  readonly archivedAt?: string | null;
  readonly updatedAt?: string | null;
  readonly lastUserMessageAt?: string | null;
  readonly createdAt?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
  /** Paseo persistence handle; mux chats carry their binding in it (see `decodePluginPersistence` in server/rpc.ts). */
  readonly persistence?: { readonly sessionId?: string; readonly metadata?: Readonly<Record<string, unknown>> | null } | null;
}

export type RemoteAgentListEntry = { readonly agent: RemoteAgentSnapshot } | RemoteAgentSnapshot;

/** A native session reference (`agent_session`), as bindings and `metadata.mux` record it. */
export interface RemoteSessionRef {
  readonly kind: string;
  readonly value: string;
}

/** One unarchived mux chat on a remote host, bound to a pane there. */
export interface RemoteBoundChat {
  readonly agentId: string;
  /** Harness adapter id (`claude`, `pi`, ...); the pane's provider must be `mux-<harness>`. */
  readonly harness: string;
  /** The native session the chat was bound to; null for a lazy ref not yet adopted. */
  readonly sessionRef: RemoteSessionRef | null;
  /** From `metadata.mux.outcome`; null when the remote host never mirrored metadata (binding read from persistence). */
  readonly outcome: "active" | "readonly" | null;
  readonly activityMs: number;
}

/** `localTerminalId -> chats bound to it`, best candidate first (see {@link remoteBoundIndex}). */
export type RemoteBoundChats = ReadonlyMap<string, readonly RemoteBoundChat[]>;

/** Must match `PERSISTENCE_VERSION` in server/binding.ts (a test pins this). */
export const MUX_PERSISTENCE_VERSION = 1;

export function unwrapAgentEntry(entry: RemoteAgentListEntry): RemoteAgentSnapshot | null {
  if (typeof entry !== "object" || entry === null) return null;
  if ("agent" in entry && typeof entry.agent === "object" && entry.agent !== null) {
    return entry.agent;
  }
  return entry as RemoteAgentSnapshot;
}

export function agentActivityMs(agent: RemoteAgentSnapshot): number {
  const updated = agent.updatedAt ? Date.parse(agent.updatedAt) || 0 : 0;
  const user = agent.lastUserMessageAt ? Date.parse(agent.lastUserMessageAt) || 0 : 0;
  if (updated > 0 || user > 0) return Math.max(updated, user);
  return agent.createdAt ? Date.parse(agent.createdAt) || 0 : 0;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asSessionRef(value: unknown): RemoteSessionRef | null {
  const record = asRecord(value);
  if (!record || typeof record.kind !== "string" || typeof record.value !== "string" || !record.value) return null;
  return { kind: record.kind, value: record.value };
}

function harnessOfProvider(provider: unknown): string | null {
  return typeof provider === "string" && provider.startsWith("mux-") && provider.length > 4 ? provider.slice(4) : null;
}

interface DecodedBinding {
  readonly terminalId: string;
  readonly harness: string;
  readonly sessionRef: RemoteSessionRef | null;
}

/** The binding a mux chat persists (always written, unlike the best-effort `metadata.mux` mirror). */
function persistedBinding(agent: RemoteAgentSnapshot): DecodedBinding | null {
  const harness = harnessOfProvider(agent.provider);
  const handle = agent.persistence;
  if (!harness || !handle) return null;
  let raw: unknown = handle.metadata?.pluginProviderPersistence;
  if (raw === undefined && typeof handle.sessionId === "string" && handle.sessionId.startsWith("plugin:")) {
    try {
      raw = JSON.parse(handle.sessionId.slice(7));
    } catch {
      return null;
    }
  }
  const record = asRecord(raw);
  if (!record || record.version !== MUX_PERSISTENCE_VERSION) return null;
  const data = asRecord(record.data);
  if (!data || typeof data.terminalId !== "string" || !data.terminalId || data.harness !== harness) return null;
  return { terminalId: data.terminalId, harness, sessionRef: asSessionRef(data.sessionRef) };
}

interface DecodedMetadata extends DecodedBinding {
  readonly outcome: "active" | "readonly" | null;
}

function metadataBinding(agent: RemoteAgentSnapshot): DecodedMetadata | null {
  const mux = asRecord(agent.metadata?.[MUX_METADATA_KEY]);
  if (!mux) return null;
  if (mux.version !== undefined && mux.version !== MUX_METADATA_VERSION) return null;
  if (typeof mux.terminalId !== "string" || !mux.terminalId) return null;
  const harness = typeof mux.harness === "string" && mux.harness ? mux.harness : harnessOfProvider(agent.provider);
  if (!harness) return null;
  const outcome = mux.outcome === "active" || mux.outcome === "readonly" ? mux.outcome : null;
  return { terminalId: mux.terminalId, harness, sessionRef: asSessionRef(mux.sessionRef), outcome };
}

/** The chat's bound terminal ID (`persistence` preferred, falling back to `metadata.mux`), or null when unknown. */
export function boundTerminalIdOf(agent: RemoteAgentSnapshot | null | undefined): string | null {
  if (!agent) return null;
  const binding = persistedBinding(agent) ?? metadataBinding(agent);
  return binding?.terminalId ?? null;
}

/** The chat's binding: persistence is authoritative; `metadata.mux` adds the outcome, or stands in when persistence is unreadable. */
function boundChatOf(agent: RemoteAgentSnapshot, activityMs: number): { terminalId: string; chat: RemoteBoundChat } | null {
  const persisted = persistedBinding(agent);
  const meta = metadataBinding(agent);
  const binding = persisted ?? meta;
  if (!binding) return null;
  const outcome = meta && meta.terminalId === binding.terminalId && meta.harness === binding.harness ? meta.outcome : null;
  return {
    terminalId: binding.terminalId,
    chat: { agentId: agent.id, harness: binding.harness, sessionRef: binding.sessionRef, outcome, activityMs },
  };
}

/** Active chats first, then chats with an unknown outcome, then frozen ones; newest first; ties by agent id. */
const OUTCOME_RANK = { active: 0, unknown: 1, readonly: 2 } as const;
function compareBoundChats(a: RemoteBoundChat, b: RemoteBoundChat): number {
  return (
    OUTCOME_RANK[a.outcome ?? "unknown"] - OUTCOME_RANK[b.outcome ?? "unknown"] ||
    b.activityMs - a.activityMs ||
    a.agentId.localeCompare(b.agentId)
  );
}

/**
 * Index a remote Paseo host's unarchived mux chats by the pane they are bound to (`localTerminalId -> chats`), mirroring
 * how `muxChats` in server/rpc.ts reads them:
 * - The binding comes from the chat's plugin persistence, falling back to the best-effort `metadata.mux` mirror.
 * - Repeated `agent.id` entries across pages are deduplicated (newest snapshot wins); archived chats are dropped.
 * - Frozen (`outcome: "readonly"`) chats remain indexed after active ones for diagnostics, while
 *   {@link pickRemoteBoundChat} skips them so reopening a pane whose chat froze binds a fresh writable chat.
 */
export function remoteBoundIndex(entries: readonly RemoteAgentListEntry[]): RemoteBoundChats {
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

  const byTerminal = new Map<string, RemoteBoundChat[]>();
  for (const { agent, activityMs } of byId.values()) {
    if (agent.archivedAt) continue;
    const bound = boundChatOf(agent, activityMs);
    if (!bound) continue;
    const list = byTerminal.get(bound.terminalId);
    if (list) list.push(bound.chat);
    else byTerminal.set(bound.terminalId, [bound.chat]);
  }
  for (const list of byTerminal.values()) list.sort(compareBoundChats);
  return byTerminal;
}

/**
 * The chat a remote pane's row should open, or null when none of the chats bound to its terminal belongs to the agent
 * now running there. Mirrors `liveChat` in server/rpc-chats.ts as far as the client can see: a plain pane or one with no
 * harness has no chat; frozen (`outcome: "readonly"`) chats stay read-only history rather than blocking a fresh bind;
 * the chat's harness must be the pane's; and when both the chat and the pane know their native session, they must be
 * the same session (an older conversation after `/new` is history, not the pane's chat).
 */
export function pickRemoteBoundChat(
  chats: readonly RemoteBoundChat[] | undefined,
  pane: { readonly plain: boolean; readonly provider: string | null; readonly sessionRef?: RemoteSessionRef | null },
): RemoteBoundChat | null {
  if (!chats || chats.length === 0 || pane.plain) return null;
  const harness = harnessOfProvider(pane.provider);
  if (!harness) return null;
  const paneRef = pane.sessionRef ?? null;
  for (const chat of chats) {
    if (chat.outcome === "readonly") continue;
    if (chat.harness !== harness) continue;
    if (paneRef && chat.sessionRef && (paneRef.kind !== chat.sessionRef.kind || paneRef.value !== chat.sessionRef.value)) continue;
    return chat;
  }
  return null;
}

export interface RemoteProviderEntry {
  readonly provider: string;
  readonly available?: boolean;
  /** Why the provider is unavailable, as the host reports it (paseo-mux's availability diagnostic). */
  readonly error?: string | null;
}

/** What a remote Paseo host's `providers.listAvailable()` says about paseo-mux there (see {@link summarizeRemoteMuxProviders}). */
export interface RemoteMuxProviderSummary {
  /** Usable `mux-*` provider IDs (see {@link remoteMuxProviders}). */
  readonly available: ReadonlySet<string>;
  /** Whether the host lists any `mux-*` provider at all, usable or not: paseo-mux is installed there. */
  readonly listed: boolean;
  /** The first non-empty reason an unavailable `mux-*` provider gave, in listing order; null when none did. */
  readonly unavailableReason: string | null;
}

/**
 * Summarize the `mux-*` providers a remote Paseo host lists. A host that lists them but reports every one unavailable
 * (`listed` with an empty `available`) has paseo-mux installed but no terminal backend it can use, which is not the same
 * as a host without paseo-mux (nothing listed).
 */
export function summarizeRemoteMuxProviders(entries: readonly RemoteProviderEntry[]): RemoteMuxProviderSummary {
  const available = new Set<string>();
  let listed = false;
  let unavailableReason: string | null = null;
  for (const entry of entries) {
    if (typeof entry?.provider !== "string" || !entry.provider.startsWith("mux-")) continue;
    listed = true;
    // Always available on its own host, so it says nothing about the terminal backends there and nothing can attach to it.
    if (entry.provider === RETIRED_PROVIDER_ID) continue;
    if (entry.available !== false) {
      available.add(entry.provider);
    } else if (unavailableReason === null && typeof entry.error === "string" && entry.error.trim()) {
      unavailableReason = entry.error.trim();
    }
  }
  return { available, listed, unavailableReason };
}

/**
 * Extract the set of usable `mux-*` provider IDs on a remote Paseo host from `providers.listAvailable().providers`.
 * A provider the host reports as `available: false` (e.g. no terminal backend reachable there) is left out, so the
 * screen never offers a bind that would fail; an entry without `available` counts as usable.
 */
export function remoteMuxProviders(entries: readonly RemoteProviderEntry[]): ReadonlySet<string> {
  return summarizeRemoteMuxProviders(entries).available;
}
