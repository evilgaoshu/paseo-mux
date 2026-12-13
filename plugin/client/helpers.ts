import { cleanTitle } from "../shared/labels.js";
import {
  configuredRemoteHostAlias,
  filterAliasTargetHosts,
  formatRemoteHostOptionLabel,
  localTerminalIdOnRemote,
  matchRemoteHost,
  normalizeRemoteHostAliases,
  pickRemoteBoundChat,
  remoteBoundIndex,
  remoteHostOf,
  remoteMuxProviders,
  resolveRemoteHost,
  validateRemoteHostAlias,
  type RemoteAgentListEntry,
  type RemoteAgentSnapshot,
  type RemoteBoundChat,
  type RemoteBoundChats,
  type RemoteHostAliases,
  type RemoteHostAliasValidation,
  type RemoteHostConnectionStatus,
  type RemoteHostResolution,
  type RemoteHostSummary,
  type RemoteProviderEntry,
  type RemoteSessionRef,
} from "../shared/remote.js";
import type { BackendKind, BackendsHealth, CompanionStatus, Diagnostics, InputMode, OverviewAgent, PaneAgentStatus, PaseoUsageGuard } from "../shared/rpc.js";
import type { FlatAgent, PaneFilter } from "./view.js";
import { agoText, cacheSpeech, spoken, stateDurationSpeech, type CacheState } from "./time.js";

/** Pure helpers for the Mux client UI (no React, no React Native). */

export interface LaunchAgentOption {
  id: string;
  provider: string;
  label: string;
}

export const TERMINAL_LAUNCH_ID = "terminal";

/** Launchable dedicated agents shown in "Start a chat" and "New agent in this workspace". */
export const LAUNCHABLE_AGENTS: readonly LaunchAgentOption[] = [
  { id: "agy", provider: "mux-agy", label: "Antigravity" },
  { id: "claude", provider: "mux-claude", label: "Claude Code" },
  { id: "codex", provider: "mux-codex", label: "Codex" },
  { id: "pi", provider: "mux-pi", label: "Pi" },
];

/** Filter launchable agents to those enabled in the plugin's host settings. */
export function availableLaunchAgents(
  enabledHarnesses?: Readonly<Record<string, boolean>>,
  piEnabled?: boolean,
): LaunchAgentOption[] {
  return LAUNCHABLE_AGENTS.filter((agent) => {
    if (enabledHarnesses && agent.id in enabledHarnesses) return enabledHarnesses[agent.id] !== false;
    if (agent.id === "pi" && piEnabled === false) return false;
    return true;
  });
}

export { OVERVIEW_SCREEN_ID } from "../shared/notifications.js";

export const OVERVIEW_QUERY_KEY = ["mux", "overview"] as const;
export const OVERVIEW_REFETCH_MS = 10_000;
export const OVERVIEW_STALE_MS = 5_000;

const STATUS_LABELS: Record<PaneAgentStatus, string> = {
  idle: "Idle",
  working: "Working",
  blocked: "Blocked",
  done: "Done",
  unknown: "Unknown",
};

export function statusLabel(status: PaneAgentStatus): string {
  return STATUS_LABELS[status];
}

/** Status is never colour alone: each has a glyph and a word. */
const STATUS_GLYPHS: Record<PaneAgentStatus, string> = { working: "▶\uFE0E", blocked: "!", done: "✓", idle: "○", unknown: "?" };

export function statusGlyph(status: PaneAgentStatus): string {
  return STATUS_GLYPHS[status];
}

/** True when a non-plain agent finished a turn while unseen and is not currently working or blocked. */
export function isFinishedUnseen(agent: Pick<OverviewAgent, "plain" | "status"> & { finishedUnseen?: boolean }): boolean {
  return !agent.plain && Boolean(agent.finishedUnseen) && (agent.status === "idle" || agent.status === "done");
}

/**
 * Display-only single-line summary for an overview row:
 * - Blocked non-plain agents show their active `pendingDecision.summary`.
 * - Finished-unseen, idle, or done non-plain agents show their latest `lastReply.text`.
 * - Plain, working, and unknown rows (or empty/missing summaries) return null.
 */
export function agentRowSummary(
  agent: Pick<OverviewAgent, "plain" | "status" | "finishedUnseen" | "pendingDecision" | "lastReply">,
): { kind: "decision" | "reply"; text: string } | null {
  if (agent.plain) return null;
  if (agent.status === "blocked") {
    const summary = agent.pendingDecision?.summary.trim();
    return summary ? { kind: "decision", text: summary } : null;
  }
  if (isFinishedUnseen(agent) || agent.status === "idle" || agent.status === "done") {
    const text = agent.lastReply?.text.trim();
    return text ? { kind: "reply", text } : null;
  }
  return null;
}

function truncateBannerSummary(text: string, maxChars: number): string {
  const trimmed = text.trim();
  const chars = Array.from(trimmed);
  if (chars.length <= maxChars) return trimmed;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("").trimEnd()}…`;
}

/**
 * Compact display text for the blocked-agents banner (up to 3 agents, bounded per item so mobile banners stay compact).
 */
export function blockedBannerText(blocked: ReadonlyArray<{ agent: OverviewAgent }>): string {
  if (blocked.length === 0) return "";
  if (blocked.length === 1) {
    const { agent } = blocked[0]!;
    const label = agentLabel(agent);
    const summary = agent.pendingDecision?.summary.trim();
    return summary ? `${label}: ${truncateBannerSummary(summary, 100)}` : label;
  }
  const items = blocked.slice(0, 3).map(({ agent }) => {
    const label = agentLabel(agent);
    const summary = agent.pendingDecision?.summary.trim();
    return summary ? `${label} (${truncateBannerSummary(summary, 48)})` : label;
  });
  return items.join(", ") + (blocked.length > 3 ? ", …" : "");
}

const RAW_HASH_ID_RE = /^(?:sp|tb|hc:(?:[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/)?(?:ws:sp|tab:))[0-9a-f]{12,}$/i;

/**
 * The workspace as the backend names it; its number when it has no human name (or only a raw hash id). A bare number
 * is an automatic name (tmux's sessions `0`, `1`…), so it reads `workspace 0`, not a lone `0`.
 */
export function workspaceText(workspace: { number: number; label: string }): string {
  const label = workspace.label.trim();
  if (!label || RAW_HASH_ID_RE.test(label)) return `workspace ${workspace.number}`;
  return /^\d+$/.test(label) ? `workspace ${label}` : label;
}

/**
 * True when `label` is a human-chosen workspace name rather than empty, `"default"` (case-insensitive),
 * an automatic bare number (`"0"`, `"1"`), or a raw backend hash id.
 */
export function isMeaningfulWorkspaceLabel(label: string): boolean {
  const trimmed = label.trim();
  if (!trimmed) return false;
  if (trimmed.toLowerCase() === "default") return false;
  if (/^\d+$/.test(trimmed)) return false;
  if (RAW_HASH_ID_RE.test(trimmed)) return false;
  return true;
}

const WINDOWS_DRIVE_RE = /^[a-zA-Z]:$/;

/**
 * Derive a repository/project name from a working directory path:
 * - normalizes both `/` and `\` and strips trailing slashes;
 * - if a `.worktrees` segment is present (e.g. `/repo/paseo-mux/.worktrees/fix-x/...`), extracts the parent repo directory name (`paseo-mux`);
 * - otherwise uses the final path segment;
 * - returns null for empty paths, filesystem roots (`/` or `C:\`), `.`/`..`, or raw backend hash ids.
 */
export function projectNameFromPath(path: string | null | undefined): string | null {
  if (!path) return null;
  const trimmed = path.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return null;
  const worktreesIndex = parts.findIndex((segment) => segment.toLowerCase() === ".worktrees");
  const candidate = worktreesIndex === -1 ? parts[parts.length - 1] : worktreesIndex > 0 ? parts[worktreesIndex - 1] : null;
  if (!candidate) return null;
  if (WINDOWS_DRIVE_RE.test(candidate) || candidate === "." || candidate === ".." || RAW_HASH_ID_RE.test(candidate)) {
    return null;
  }
  return candidate;
}

export interface DerivedProject {
  /** Normalized merge key distinguishing named projects (`named:…`) from generic fallbacks (`fallback:…`). */
  key: string;
  /** Human-readable project name displayed in section headers and row project tags. */
  name: string;
  /** True when no explicit workspace label or usable cwd was available, so the group sorts last. */
  isFallback: boolean;
}

/**
 * Derive a pane's (or workspace's) project identity for dynamic Project grouping:
 * 1. Meaningful explicit `workspace.label` wins directly (so multiple workspaces named e.g. `paseo-mux` merge).
 * 2. Otherwise derive from `agentCwd` (falling back to `workspace.cwd`), normalizing `.worktrees` paths.
 * 3. Otherwise fall back to `workspaceText(workspace)` marked `isFallback: true`.
 */
export function deriveProject(
  workspace: { number: number; label: string; cwd?: string | null },
  agentCwd?: string | null,
): DerivedProject {
  const trimmed = workspace.label.trim();
  if (isMeaningfulWorkspaceLabel(trimmed)) {
    return { key: `named:${trimmed.toLowerCase()}`, name: trimmed, isFallback: false };
  }
  const fromPath = projectNameFromPath(agentCwd) ?? projectNameFromPath(workspace.cwd);
  if (fromPath) {
    return { key: `named:${fromPath.toLowerCase()}`, name: fromPath, isFallback: false };
  }
  const fallback = workspaceText(workspace);
  return { key: `fallback:${fallback.toLowerCase()}`, name: fallback, isFallback: true };
}

/** The tab as the backend names it. Auto numeric names and raw hash ids render as `tab N`. */
export function tabText(tab: { number: number; label: string }): string {
  const label = tab.label.trim();
  return !label || label === String(tab.number) || RAW_HASH_ID_RE.test(label) ? `tab ${tab.number}` : label;
}

/**
 * The pane's own name when the backend user set one. Without one, a pane is told apart by its number (`pane 2`) only when its
 * tab holds more than one pane, because only then are two rows otherwise indistinguishable.
 */
export function paneText(agent: { paneLabel: string | null; paneNumber: number | null }, tabPanes: number): string {
  const label = agent.paneLabel?.trim();
  if (label) return label;
  return tabPanes > 1 && agent.paneNumber !== null ? `pane ${agent.paneNumber}` : "";
}

/** What a pane with no agent is doing, in the backend's terms: `Shell`, or the program in the foreground. */
export function plainState(agent: { isShell: boolean; program: string | null }): string {
  return agent.isShell ? "Shell" : agent.program ?? "Terminal";
}

/**
 * What a plain row shows next to its `$` glyph. When the pane's name is just the program (`vim`, `zsh`) the name is
 * the title and the state word is dropped, so the row reads "$ vim", not "$ vim vim" or "$ Shell zsh".
 */
export function plainRowTitle(agent: { isShell: boolean; program: string | null }, label: string): { state: string; name: string | null } {
  const state = plainState(agent);
  const same = (a: string | null) => a !== null && a.trim().toLowerCase() === label.trim().toLowerCase();
  if (same(agent.program) || same(state)) return { state: agent.program ?? state, name: null };
  return { state, name: label };
}

/** The last two segments of a path with a leading ellipsis, so a long absolute folder stays useful in a narrow line. */
export function shortPath(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts.length <= 2 ? path : `…/${parts.slice(-2).join("/")}`;
}

/** One sentence for screen readers. Uses minute-resolution wording so it doesn't change every second. */
export function agentSpeech(item: FlatAgent, label: string, cache: CacheState, nowMs: number): string {
  const { agent } = item;
  const state = agent.plain
    ? plainState(agent).toLowerCase()
    : [
        isFinishedUnseen(agent) ? "finished, unseen" : statusLabel(agent.status).toLowerCase(),
        stateDurationSpeech(agent.stateChangedAt, agent.stateChangedExact, nowMs),
      ].filter(Boolean).join(" ");
  const parts = [label, state];
  const badge = harnessBadgeSpec(agent);
  if (badge?.label && badge.label.trim().toLowerCase() !== label.trim().toLowerCase()) parts.push(badge.label);
  if (badge?.experimental) parts.push("experimental");
  const summary = agentRowSummary(agent);
  if (summary) {
    parts.push(
      summary.kind === "decision"
        ? `needs ${agent.pendingDecision?.kind === "question" ? "answer" : "approval"}: ${summary.text}`
        : `last reply: ${summary.text}`,
    );
  }
  if (agent.inputMode === "degraded") parts.push("degraded, backend fallback without companion");
  else if (agent.inputReady === false) parts.push("read-only, input unavailable");
  const tab = tabText(item.tab);
  const pane = paneText(agent, item.tabPanes);
  parts.push(`workspace ${workspaceText(item.workspace)}`, tab.startsWith("tab ") ? tab : `tab ${tab}`);
  if (pane) parts.push(pane.startsWith("pane ") ? pane : `pane ${pane}`);
  const active = agoText(agent.lastActivityAt, nowMs, false);
  if (active && active !== "<1m") parts.push(`active ${spokenAgo(agent.lastActivityAt, nowMs)}`);
  else if (active) parts.push("active less than a minute ago");
  const cacheSentence = cacheSpeech(cache);
  if (cacheSentence) parts.push(cacheSentence);
  return parts.join(", ");
}

function spokenAgo(iso: string | null, nowMs: number): string {
  return `${spoken((nowMs - Date.parse(iso ?? "")) / 1000)} ago`;
}

export type StatusTone = "success" | "warning" | "danger" | "muted" | "accent";

export interface HarnessBadgeSpec {
  id: "claude" | "codex" | "agy" | "pi" | "generic";
  label: string;
  /**
   * Paseo provider id whose official icon the badge draws (Paseo ≥ 0.19 `ProviderIcon`), or null for the generic robot.
   * `icon`/`glyph` and `color` are the fallback on older hosts.
   */
  provider: string | null;
  color: string | null;
  icon?: string;
  glyph?: string;
  /** True when the adapter is experimental (display-only; never changes provider ID or runtime behavior). */
  experimental?: boolean;
}

type HarnessId = HarnessBadgeSpec["id"];

const HARNESS_BADGES: Record<Exclude<HarnessId, "generic">, HarnessBadgeSpec> = {
  claude: { id: "claude", label: "Claude Code", provider: "claude", color: "#D97757", icon: "Sparkles" },
  codex: { id: "codex", label: "Codex", provider: "codex", color: "#10A37F", icon: "CodeXml" },
  agy: { id: "agy", label: "Antigravity", provider: "antigravity", color: "#60A5FA", icon: "Triangle" },
  pi: { id: "pi", label: "Pi", provider: "pi", color: "#C084FC", glyph: "π" },
};

function knownHarness(id: string): Exclude<HarnessId, "generic"> | null {
  return Object.hasOwn(HARNESS_BADGES, id) ? (id as Exclude<HarnessId, "generic">) : null;
}

/**
 * Visual badge metadata for an agent harness (null for plain non-agent terminal panes).
 *
 * The badge follows the adapter that owns the chat (`provider`, always `mux-<adapter id>`), not the program the backend
 * detects in the pane (`kind`): a chat bound under the generic adapter stays generic even after the pane is later
 * detected as Claude, and its badge must say so. `kind` decides only when there is no owning adapter, and names the
 * program on a generic badge so opencode, omp, gemini… can be told apart. A generic badge also asks Paseo for that
 * program's icon (it has ones for opencode and omp, and draws its robot for the rest), except for a program Mux has its
 * own adapter for: that icon would claim the adapter drives the chat.
 */
export function harnessBadgeSpec(agent: { plain?: boolean; kind?: string | null; harness?: string | null; provider?: string | null }): HarnessBadgeSpec | null {
  if (agent.plain) return null;
  const kind = agent.kind?.trim() || null;
  const provider = agent.provider?.trim().toLowerCase() ?? "";
  const adapter = provider.startsWith("mux-") ? provider.slice(4) : null;
  const id = adapter !== null ? knownHarness(adapter) : knownHarness(kind?.toLowerCase() ?? "");
  if (id) {
    const badge = HARNESS_BADGES[id];
    return { ...badge, label: (adapter !== null ? agent.harness?.trim() : null) || badge.label };
  }
  const program = kind && !knownHarness(kind.toLowerCase()) && kind.toLowerCase() !== "antigravity" ? kind.toLowerCase() : null;
  return { id: "generic", label: kind ?? (agent.harness?.trim() || "Agent"), provider: program, color: null, icon: "Bot", experimental: true };
}

export function statusTone(status: PaneAgentStatus): StatusTone {
  switch (status) {
    case "working":
      return "accent";
    case "blocked":
      return "warning";
    case "done":
      return "success";
    case "idle":
    case "unknown":
      return "muted";
  }
}

export type StatusFilterId = Exclude<PaneFilter, "all">;

const STATUS_FILTER_ICONS: Record<StatusFilterId, string> = {
  blocked: "CircleAlert",
  finished: "CircleCheck",
  working: "Play",
  idle: "Circle",
  terminals: "Terminal",
};

/** Lucide icon name for a Status filter chip, or null for `all` (kept iconless). */
export function statusFilterIconName(filter: StatusFilterId): string;
export function statusFilterIconName(filter: PaneFilter): string | null;
export function statusFilterIconName(filter: PaneFilter): string | null {
  return filter === "all" ? null : STATUS_FILTER_ICONS[filter];
}

/** Semantic tone for an unselected Status filter chip's icon (`muted` for idle and terminals). */
export function statusFilterIconTone(filter: StatusFilterId): StatusTone;
export function statusFilterIconTone(filter: PaneFilter): StatusTone | null;
export function statusFilterIconTone(filter: PaneFilter): StatusTone | null {
  switch (filter) {
    case "all":
      return null;
    case "blocked":
      return statusTone("blocked");
    case "finished":
      return statusTone("done");
    case "working":
      return statusTone("working");
    case "idle":
    case "terminals":
      return "muted";
  }
}

const RPC_ERROR_META_SUFFIX = /(?:^|\s+)(?:requestType|code)=\S+(?:\s+(?:requestType|code)=\S+)*$/;

function cleanErrorText(raw: string): string {
  return raw.replace(RPC_ERROR_META_SUFFIX, "").trim();
}

export function errorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null && "userMessage" in error) {
    const userMessage = (error as { userMessage?: unknown }).userMessage;
    if (typeof userMessage === "string") {
      const cleaned = cleanErrorText(userMessage);
      if (cleaned) return cleaned;
    }
  }
  if (error instanceof Error && error.message) {
    const cleaned = cleanErrorText(error.message);
    if (cleaned) return cleaned;
  }
  if (typeof error === "string" && error) {
    const cleaned = cleanErrorText(error);
    if (cleaned) return cleaned;
  }
  return "Something went wrong";
}

/** Returns an error for an unusable folder path, else null. The server validates authoritatively (and expands a leading `~`). */
export function validateFolder(path: string): string | null {
  return path.trim() ? null : "Enter a folder path";
}

/** Readable agent label, the same one Paseo's Import session sheet shows (see shared/labels.ts). */
export function agentLabel(agent: { title: string | null; name: string | null; kind: string | null; terminalId: string; program?: string | null }): string {
  return cleanTitle(agent.title) ?? agent.name ?? agent.kind ?? agent.program ?? agent.terminalId;
}


/** Command that sets up Paseo and the paseo-mux plugin on another machine, so its own daemon can serve its panes. */
export const PASEO_MUX_INSTALL_COMMAND = "npm install -g @getpaseo/cli && paseo plugin install git:evilgaoshu/paseo-mux:plugin";

export {
  configuredRemoteHostAlias,
  filterAliasTargetHosts,
  formatRemoteHostOptionLabel,
  localTerminalIdOnRemote,
  matchRemoteHost,
  normalizeRemoteHostAliases,
  pickRemoteBoundChat,
  remoteBoundIndex,
  remoteHostOf,
  remoteMuxProviders,
  resolveRemoteHost,
  validateRemoteHostAlias,
  type RemoteAgentListEntry,
  type RemoteAgentSnapshot,
  type RemoteBoundChat,
  type RemoteBoundChats,
  type RemoteHostAliases,
  type RemoteHostAliasValidation,
  type RemoteHostConnectionStatus,
  type RemoteHostResolution,
  type RemoteHostSummary,
  type RemoteProviderEntry,
  type RemoteSessionRef,
};

/**
 * Why the New sheet can't start an agent in `workspace`, or null when it can. A remote workspace's folder is on another
 * machine, and an agent started from here runs on this one; a workspace with no folder gives an agent nowhere to start.
 */
export function agentBlockedReason(
  workspace: { id?: string; backend?: BackendKind; cwd: string | null; remoteMachines: readonly string[] } | null,
): string | null {
  if (!workspace) return null;
  const isRex = backendOf({ backend: workspace.backend, workspaceId: workspace.id }) === "rex";
  const [machine, ...more] = workspace.remoteMachines;
  if (machine) {
    const where = more.length === 0 ? machine : "other machines";
    const fallback = isRex ? "Create a pane in Rex instead" : "Open a terminal here instead";
    return `This workspace runs on ${where}, and an agent started here would run on this machine. ${fallback}, or start the agent from ${more.length === 0 ? `${machine}'s` : "their"} own Paseo.`;
  }
  if (!workspace.cwd) {
    return isRex
      ? "This workspace has no folder, so an agent can't start in it. Pick a folder, or create a pane in Rex."
      : "This workspace has no folder, so an agent can't start in it. Pick a folder, or open a terminal.";
  }
  return null;
}

/** Mux capability and bound-chat index probed from an online remote Paseo host. */
export interface RemoteHostTargetState {
  /** Whether `paseo-mux` is installed on the target host. Derived from `muxProviders` when omitted. */
  readonly muxCapable?: boolean;
  /** Optional set or list of `mux-*` provider IDs registered on the target host (from `remoteMuxProviders`). */
  readonly muxProviders?: ReadonlySet<string> | readonly string[];
  /** `localTerminalId -> chats bound to it` on the target host, best first (from `remoteBoundIndex`). */
  readonly boundAgents?: RemoteBoundChats;
}

export interface RowActionsOptions {
  readonly canNavigate: boolean;
  /** Configured Paseo hosts (from `useHosts()`). */
  readonly hosts?: readonly RemoteHostSummary[];
  /** Current host's `serverId` (`props.host.id`), excluded from remote host matching. */
  readonly currentServerId?: string | null;
  /** Explicit remote machine -> Paseo `serverId` aliases (from `muxSettings`). */
  readonly remoteHostAliases?: RemoteHostAliases | null;
  /** Per-host mux capability and bound-chat lookup keyed by target `serverId`. */
  readonly remoteTargets?: ReadonlyMap<string, RemoteHostTargetState> | Readonly<Record<string, RemoteHostTargetState>>;
  /** Optional pre-resolved target host state for this row's remote machine. */
  readonly remoteTarget?: (RemoteHostTargetState & { readonly serverId: string }) | null;
  /** The row's remote machine matched a Paseo host that is still being probed (`loading`): its chat action isn't known yet. */
  readonly remoteLoading?: boolean;
}

/** What a pane's row offers. Pure so the tests can pin it: the row only renders these. */
export interface RowActions {
  /**
   * Open the pane's Paseo chat (or bind one); never offered for a pane with no agent.
   * For a remote `herdr-core` pane, offered when a chat is already bound or when `<machine>` matches an online,
   * mux-capable Paseo host (`serverId`).
   */
  openAgent: "open" | "bind" | null;
  /** Open the pane as a Paseo terminal. Agent panes call it "Open in terminal"; plain panes "Open existing terminal". */
  openTerminal: boolean;
  /** Restart the agent in place; never offered for a remote `herdr-core` pane (its process is on the other machine). */
  restart: boolean;
  /** Close the terminal pane via its backend (local or remote herdr-core / Rex). */
  closePane: boolean;
  /** Target Paseo host `serverId` when `openAgent` targets a matched remote `herdr-core` host; omitted otherwise. */
  serverId?: string;
  /** Bound Paseo chat `agentId` on `serverId` when `openAgent === "open"` targets a remote host (`null` when `"bind"`); omitted otherwise. */
  remoteAgentId?: string | null;
  /**
   * Set (only) while a remote `herdr-core` pane's target host is still being probed and no chat is known yet: the chat
   * action may appear once it loads, so the row waits rather than falling back to Open terminal.
   */
  remoteLoading?: true;
}

function lookupRemoteTargetState(
  remoteTargets: RowActionsOptions["remoteTargets"],
  serverId: string,
): RemoteHostTargetState | undefined {
  if (!remoteTargets) return undefined;
  if (remoteTargets instanceof Map || typeof (remoteTargets as ReadonlyMap<string, RemoteHostTargetState>).get === "function") {
    return (remoteTargets as ReadonlyMap<string, RemoteHostTargetState>).get(serverId);
  }
  const record = remoteTargets as Readonly<Record<string, RemoteHostTargetState>>;
  return Object.hasOwn(record, serverId) ? record[serverId] : undefined;
}

function hasMuxPluginOnTarget(state: RemoteHostTargetState | undefined): boolean {
  if (!state || state.muxCapable === false) return false;
  if (state.muxProviders !== undefined) {
    for (const provider of state.muxProviders) {
      if (typeof provider === "string" && provider.startsWith("mux-")) return true;
    }
    return false;
  }
  return state.muxCapable === true;
}

function targetSupportsProvider(state: RemoteHostTargetState, provider: string): boolean {
  if (!hasMuxPluginOnTarget(state)) return false;
  if (state.muxProviders === undefined) return true;
  if (!provider.startsWith("mux-")) return false;
  for (const candidate of state.muxProviders) {
    if (candidate === provider) return true;
  }
  return false;
}

export function rowActions(
  agent: {
    terminalId?: string;
    paneId?: string;
    plain: boolean;
    paseoAgentId: string | null;
    provider: string | null;
    cwd: string | null;
    attach: unknown;
    canRestart: boolean;
    /** Remote panes: the native session the pane runs, when the backend reported it. */
    sessionRef?: RemoteSessionRef | null;
  },
  opts: RowActionsOptions,
): RowActions {
  const { canNavigate } = opts;
  const machine = agent.terminalId ? remoteHostOf(agent.terminalId) : null;
  const remote = machine !== null;
  const hasCwd = Boolean(agent.cwd);
  const openTerminal = Boolean(canNavigate && agent.attach && (hasCwd || remote));
  const restart = remote ? false : agent.canRestart;
  const closePane = true;

  if (!canNavigate) {
    return { openAgent: null, openTerminal, restart, closePane };
  }

  if (remote && agent.terminalId && machine) {
    const prefix = agent.terminalId.startsWith("hc:") ? "hc:" : "rex:";
    const localTerminalId = localTerminalIdOnRemote(agent.terminalId);
    const paneIdValid =
      agent.paneId === undefined ||
      (!agent.paneId.startsWith("hc:") && !agent.paneId.startsWith("rex:") && remoteHostOf(agent.paneId) === null) ||
      (agent.paneId.startsWith(prefix) && remoteHostOf(agent.paneId) === machine && localTerminalIdOnRemote(agent.paneId) !== null);

    let resolvedTarget: (RemoteHostTargetState & { readonly serverId: string }) | null = null;
    if (opts.remoteTarget) {
      if (!opts.currentServerId || opts.remoteTarget.serverId !== opts.currentServerId) {
        resolvedTarget = opts.remoteTarget;
      }
    } else if (opts.hosts) {
      const host = matchRemoteHost(machine, opts.hosts, opts.currentServerId, opts.remoteHostAliases);
      if (host) {
        const state = lookupRemoteTargetState(opts.remoteTargets, host.serverId);
        if (state) resolvedTarget = { ...state, serverId: host.serverId };
      }
    }

    if (localTerminalId && paneIdValid && resolvedTarget && hasMuxPluginOnTarget(resolvedTarget)) {
      // Only a chat bound to the agent now in the pane counts (same harness, same session when both are known).
      const remoteAgentId = pickRemoteBoundChat(resolvedTarget.boundAgents?.get(localTerminalId), agent)?.agentId ?? null;
      if (remoteAgentId) {
        return {
          openAgent: "open",
          openTerminal,
          restart,
          closePane,
          serverId: resolvedTarget.serverId,
          remoteAgentId,
        };
      }
      if (agent.paseoAgentId) {
        return { openAgent: "open", openTerminal, restart, closePane };
      }
      if (!agent.plain && agent.provider && hasCwd && targetSupportsProvider(resolvedTarget, agent.provider)) {
        return {
          openAgent: "bind",
          openTerminal,
          restart,
          closePane,
          serverId: resolvedTarget.serverId,
          remoteAgentId: null,
        };
      }
      return { openAgent: null, openTerminal, restart, closePane };
    }

    // Still probing the target host: a chat may be bound there, so don't let a tap fall through to the terminal yet.
    if (localTerminalId && paneIdValid && !resolvedTarget && opts.remoteLoading && !agent.paseoAgentId) {
      return { openAgent: null, openTerminal, restart, closePane, remoteLoading: true };
    }
  }

  return {
    openAgent: agent.paseoAgentId ? "open" : !remote && !agent.plain && agent.provider && hasCwd ? "bind" : null,
    openTerminal,
    restart,
    closePane,
  };
}

/**
 * Which single action button compact view shows for a row, or null when none applies. `remoteLoading` is a wait state:
 * the row is disabled until the remote host's chats load, so a tap can't open the terminal in place of the chat.
 */
export type PrimaryRowAction = "openAgent" | "openTerminal" | "remoteLoading" | null;

/**
 * The one main button shown in compact view: open or bind the agent's chat first, else open the pane as a terminal.
 * While a remote pane's host is still loading, it waits (`remoteLoading`) instead of falling back to the terminal.
 * Restart, duplicate archiving and secondary buttons appear in expanded view.
 */
export function primaryRowAction(actions: RowActions): PrimaryRowAction {
  if (actions.openAgent) return "openAgent";
  if (actions.remoteLoading) return "remoteLoading";
  if (actions.openTerminal) return "openTerminal";
  return null;
}

/** The value a picked suggestion puts in the field: the path plus "/" so the user can keep drilling down. */
export function folderFieldValue(path: string): string {
  return path.endsWith("/") ? path : `${path}/`;
}

/** True when the daemon must expand the text (`~`, `~/x`) before it can be used as an absolute path. */
export function needsHomeExpansion(folder: string): boolean {
  const trimmed = folder.trim();
  return trimmed === "~" || trimmed.startsWith("~/");
}

export const FOLDER_SOURCE_LABELS = { backend: "Terminal", paseo: "Paseo", filesystem: "" } as const;
export const FOLDER_SUGGEST_DEBOUNCE_MS = 150;
export const folderSuggestKey = (query: string) => ["mux", "folders", query] as const;

/**
 * Chats to archive for a row's "Archive duplicate chats" action: the server's duplicate list
 * without the row's primary chat (the one the row opens), de-duplicated, in order.
 */
export function duplicateChatsToArchive(agent: { paseoAgentId: string | null; duplicateChatIds: readonly string[] }): string[] {
  const ids = new Set<string>();
  for (const id of agent.duplicateChatIds) if (id && id !== agent.paseoAgentId) ids.add(id);
  return [...ids];
}

/** The part of an overview agent row the archive re-check reads. */
interface DuplicateRow {
  terminalId: string;
  paneId: string;
  paseoAgentId: string | null;
  duplicateChatIds: readonly string[];
}

export type DuplicateArchivePlan =
  | { skip: null; archive: string[] }
  | { skip: "mux-unavailable" | "chats-unavailable"; archive: []; detail: string }
  | { skip: "agent-gone" | "owner-changed" | "none-left"; archive: [] };

/** The part of a fresh `mux.overview` answer the archive re-check reads. */
interface FreshOverview {
  connection: { status: "connected" } | { status: "unavailable"; error: string };
  chatError: string | null;
  workspaces: readonly { tabs: readonly { agents: readonly DuplicateRow[] }[] }[];
}

/**
 * Re-check an "Archive duplicate chats" tap against a fresh overview before archiving anything. Only ids
 * the user was shown AND the fresh row still lists as duplicates are archived, and only when the same
 * terminal and pane still has the same owner chat: if the owner changed (another chat became the newest)
 * the shown list may now contain the chat in use, so nothing is archived. A degraded overview (the backend
 * unreachable, or Paseo's chat list unavailable so every row looks chat-less) archives nothing and says why.
 */
export function freshDuplicatesToArchive(shown: DuplicateRow, overview: FreshOverview): DuplicateArchivePlan {
  if (overview.connection.status === "unavailable") return { skip: "mux-unavailable", archive: [], detail: overview.connection.error };
  if (overview.chatError !== null) return { skip: "chats-unavailable", archive: [], detail: overview.chatError };
  const fresh = overview.workspaces
    .flatMap((workspace) => workspace.tabs.flatMap((tab) => tab.agents))
    .find((agent) => agent.terminalId === shown.terminalId && agent.paneId === shown.paneId);
  if (!fresh) return { skip: "agent-gone", archive: [] };
  if (fresh.paseoAgentId !== shown.paseoAgentId) return { skip: "owner-changed", archive: [] };
  const stillShown = new Set(duplicateChatsToArchive(shown));
  const archive = duplicateChatsToArchive(fresh).filter((id) => stillShown.has(id));
  return archive.length === 0 ? { skip: "none-left", archive: [] } : { skip: null, archive };
}

/** Toast text when the re-check archived nothing. */
export function duplicateArchiveSkippedMessage(plan: Exclude<DuplicateArchivePlan, { skip: null }>): string {
  switch (plan.skip) {
    case "mux-unavailable":
      return `Nothing archived: the backend couldn't be reached to check the chats (${plan.detail}).`;
    case "chats-unavailable":
      return `Nothing archived: Paseo's chat list is unavailable, so the chats can't be checked (${plan.detail}).`;
    case "agent-gone":
      return "Nothing archived: this agent is no longer listed.";
    case "owner-changed":
      return "Nothing archived: the agent's chat changed since this list was shown. Check the row and try again.";
    case "none-left":
      return "Nothing archived: those duplicate chats are already gone.";
  }
}

/**
 * Toast text for a partly failed archive, with the first failure's reason; null when every archive
 * worked (or none was tried). `total` is the number of chats the server tried to archive.
 */
export function archiveFailureMessage(total: number, failures: readonly { error: string }[]): string | null {
  if (failures.length === 0) return null;
  return `Couldn't archive ${failures.length} of ${total} duplicate chats: ${failures[0]!.error}`;
}

/** Button text for archiving `count` duplicate chats. */
export function archiveDuplicatesLabel(count: number): string {
  return `Archive ${count} duplicate ${count === 1 ? "chat" : "chats"}`;
}

/**
 * Toast text and variant after `mux.pane.close` settles. Reports a warning when the server refused to close
 * because the pane changed, surfaces a warning with the first error when any linked chat failed to archive,
 * and confirms success when the pane closed cleanly.
 */
export function paneCloseToast(result: {
  closed?: boolean;
  status?: "closed" | "changed" | "unverified";
  reason?: string;
  archived: readonly string[];
  archiveFailures: readonly { error: string }[];
}): { message: string; variant: "success" | "warning" } {
  if (result.closed === false) {
    const detail = result.reason?.trim();
    return {
      message: detail || "This pane changed; nothing was closed.",
      variant: "warning",
    };
  }
  const failed = result.archiveFailures.length;
  if (failed > 0) {
    const total = result.archived.length + failed;
    return {
      message: `Pane closed, but couldn't archive ${failed} of ${total} linked ${total === 1 ? "chat" : "chats"}: ${result.archiveFailures[0]!.error}`,
      variant: "warning",
    };
  }
  return { message: "Pane closed", variant: "success" };
}

export type CompanionAction = "install" | "replace";
export interface CompanionNotice {
  state?: CompanionStatus["state"];
  path?: string;
  title: string;
  text: string;
  action: CompanionAction | null;
  actionLabel: string | null;
}

/** Shortens `/Users/<name>/…` or `/home/<name>/…` to `~/…` for compact UI hints. */
export function compactHomePath(fullPath: string | undefined): string | null {
  if (!fullPath) return null;
  return fullPath.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~");
}

/**
 * What the screen says about the Pi input companion, and the one button that fixes it. Nothing installs the companion
 * by itself, so a missing one is reported, but only while Pi agents are on screen (they run in degraded backend fallback
 * without it), so someone who doesn't use Pi is never nagged. The text names the file written, so pressing the button is informed consent.
 */
export function companionNotice(companion: CompanionStatus | undefined, piEnabled: boolean, hasPiAgents: boolean): CompanionNotice | null {
  if (!companion || !piEnabled || companion.state === "current") return null;
  const where = companion.path ? ` at ${companion.path}` : "";
  const after = "Afterwards, run /reload in Pi agents (or restart them from ⋯).";
  const meta = { state: companion.state, ...(companion.path ? { path: companion.path } : {}) };
  switch (companion.state) {
    case "missing":
      return hasPiAgents
        ? { ...meta, title: "Pi input companion not installed", text: `Without the Pi input companion, Pi panes fall back to degraded backend input (best-effort screen draft check only; no dialog protection, native abort, or live model switching). Install copies it from this plugin to Pi's extensions folder${where}. ${after}`, action: "install", actionLabel: "Install companion" }
        : null;
    case "outdated":
      return { ...meta, title: "The Pi input companion is outdated", text: `Update replaces the file${where} with this plugin's version. ${after}`, action: "install", actionLabel: "Update companion" };
    case "foreign":
      return { ...meta, title: "Another file is in the companion's place", text: `A file that isn't this plugin's companion is${where}. Inspect it first: Replace overwrites it. ${after}`, action: "replace", actionLabel: "Replace file" };
    case "unknown":
      return { ...meta, title: "Couldn't check the Pi input companion", text: "See Troubleshooting for help.", action: null, actionLabel: null };
  }
}

/** A Pi agent on this machine: the only kind the local Pi input companion can serve. */
export function isLocalPiAgent(agent: { terminalId: string; provider?: string | null; kind?: string | null }): boolean {
  return !remoteHostOf(agent.terminalId) && (agent.provider === "mux-pi" || agent.kind === "pi");
}

/** Whether a row offers "Enable input", which opens the pane's sheet where the companion notice and its action live. */
export function offersPiInputEnable(agent: { terminalId: string; provider?: string | null; kind?: string | null; inputReady?: boolean | null; inputMode?: InputMode | null }, notice: CompanionNotice | null): boolean {
  return Boolean(notice?.action) && (agent.inputMode === "degraded" || agent.inputReady === false) && isLocalPiAgent(agent);
}

/**
 * Whether the overview shows the companion notice as a banner. The "missing" notice is left to rows and pane sheets
 * (Pi panes without the companion still take prompts through the backend). Any other notice (outdated, foreign file,
 * or a failed check) stays on the overview unless a row offers "Enable input", or nothing would show it.
 */
export function showCompanionBanner(companion: CompanionStatus | undefined, notice: CompanionNotice | null, rowOffersEnable: boolean): boolean {
  return notice !== null && companion?.state !== "missing" && !rowOffersEnable;
}

/** Resolve which backend owns a workspace or agent row (falls back to ID prefix for older daemons). */
export function backendOf(item: { backend?: BackendKind; terminalId?: string; workspaceId?: string }): BackendKind | null {
  if (item.backend) return item.backend;
  const id = item.terminalId ?? item.workspaceId ?? "";
  if (id.startsWith("hc:")) return "herdr-core";
  if (id.startsWith("rex:")) return "rex";
  if (id.startsWith("tmux:")) return "tmux";
  return null;
}

export function backendLabel(backend: BackendKind | null): string {
  if (backend === null) return "Terminal";
  if (backend === "herdr-core") return "herdr-core";
  if (backend === "rex") return "Rex (Experimental)";
  return "tmux";
}

const BACKEND_ICON_SVGS: Record<BackendKind, string> = {
  // Official Herdr ram silhouette (https://herdr.dev/live/icons/ram.svg, Apache-2.0).
  "herdr-core":
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="150 140 874 884"><path d="M2794 3710 c-129 -33 -299 -135 -359 -214 -21 -28 -26 -42 -21 -63 9 -38 154 -178 199 -192 32 -11 41 -9 104 23 171 86 354 70 475 -43 150 -138 150 -379 0 -511 -107 -95 -278 -94 -386 2 l-46 40 -11 -29 c-16 -40 -14 -122 4 -164 60 -144 264 -222 452 -174 360 92 559 494 430 868 -36 103 -81 173 -175 267 -71 72 -100 93 -180 132 -52 26 -127 54 -167 62 -96 21 -230 20 -319 -4z M2183 3695 c-116 -32 -221 -108 -273 -199 -17 -28 -30 -54 -30 -58 0 -4 20 1 45 12 66 28 220 68 294 76 64 7 65 7 137 83 40 41 71 77 69 79 -2 2 -21 8 -42 13 -55 12 -140 10 -200 -6z M2212 3388 c-159 -22 -390 -122 -559 -241 -299 -210 -585 -600 -609 -828 -12 -118 40 -251 125 -318 96 -76 178 -98 426 -116 110 -8 224 -21 254 -29 125 -34 230 -115 272 -211 11 -24 24 -81 30 -127 20 -170 65 -271 166 -374 34 -35 63 -65 63 -67 0 -1 -10 -27 -22 -57 -29 -76 -37 -259 -14 -350 42 -170 158 -318 311 -397 44 -23 98 -46 120 -52 22 -6 45 -14 51 -18 5 -5 15 -48 22 -96 6 -48 14 -92 17 -97 4 -6 415 -10 1131 -10 l1124 0 0 1584 0 1585 -55 -19 c-84 -29 -143 -68 -232 -154 l-83 -78 -54 49 c-111 102 -233 151 -391 160 -113 6 -199 -10 -298 -54 l-60 -27 -26 34 c-37 51 -120 134 -127 128 -3 -4 0 -34 7 -67 17 -89 7 -268 -21 -356 -103 -328 -377 -545 -688 -545 -161 0 -273 41 -373 137 -37 35 -66 75 -85 116 -79 173 -8 407 124 407 44 0 68 -14 117 -66 74 -78 167 -82 238 -9 60 62 72 147 33 231 -42 90 -120 130 -238 122 -50 -4 -85 -14 -131 -37 -89 -45 -122 -52 -176 -40 -92 20 -262 163 -302 253 -11 25 -21 45 -22 45 -1 -1 -30 -6 -65 -11z m-256 -505 c115 -88 129 -102 132 -131 2 -18 -2 -40 -9 -49 -7 -8 -69 -55 -138 -105 -103 -73 -130 -88 -151 -83 -35 8 -51 34 -48 74 3 31 12 42 83 92 44 31 80 61 82 66 1 4 -30 31 -69 58 -39 28 -77 56 -85 63 -18 19 -16 72 4 94 32 35 63 23 199 -79z m528 -88 c23 -24 28 -52 14 -82 l-13 -28 -141 -3 c-130 -2 -142 -1 -158 17 -23 26 -24 66 -1 91 16 18 32 20 151 20 105 0 136 -3 148 -15z" transform="translate(-80 967) scale(.22 -.22)" fill="currentColor"/></svg>',
  // Monochrome Rexie silhouette.
  rex:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill-rule="evenodd" clip-rule="evenodd" fill="currentColor" d="M11.6 4.7C16.2 3.8 21.3 6.2 21.6 10.6C21.8 13.7 19.3 15.6 15.6 15.9L11.2 16.5L15.4 17.8C14.1 20.4 11.4 21.8 8.7 21.1C6.8 20.6 5.6 19.2 5.3 17.6C4.4 17.5 3.8 16.7 4.2 15.9L4.7 14.9C3.3 14.4 2.7 13.0 3.7 11.9L4.5 11.0C3.3 10.1 3.3 8.4 4.7 7.8L6.1 7.2C5.6 5.8 6.7 4.3 8.1 4.8L8.9 5.1C9.2 3.4 10.9 2.9 11.6 4.7ZM9.8 11.0C8.8 11.0 8.1 12.1 8.2 13.4C8.3 14.6 9.2 15.5 10.2 15.4C11.2 15.3 11.9 14.2 11.8 13.0C11.7 11.8 10.8 10.9 9.8 11.0Z"/></svg>',
  // Official Simple Icons tmux mark.
  tmux:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="currentColor" d="M24 2.251V10.5H12.45V0h9.3A2.251 2.251 0 0 1 24 2.251zM12.45 11.4H24v10.5h-.008A2.25 2.25 0 0 1 21.75 24H2.25a2.247 2.247 0 0 1-2.242-2.1H0V2.251A2.251 2.251 0 0 1 2.25 0h9.3v21.6h.9V11.4zm11.242 10.5H.308a1.948 1.948 0 0 0 1.942 1.8h19.5a1.95 1.95 0 0 0 1.942-1.8z"/></svg>',
};

/** Monochrome inline SVG markup (`fill="currentColor"`) for a Backend filter chip icon. */
export function backendIconSvg(backend: BackendKind): string {
  return BACKEND_ICON_SVGS[backend];
}

export function describeBackends(backends: BackendsHealth | undefined): string[] {
  if (!backends) return [];
  const modeLabels = { auto: "Auto (herdr-core + Rex (Experimental) + tmux)", "herdr-core": "herdr-core only", rex: "Rex (Experimental) only", tmux: "tmux only" } as const;
  const modeLabel = modeLabels[backends.mode];
  const hcLine = backends.herdrCore
    ? !backends.herdrCore.enabled
      ? "herdr-core: disabled"
      : backends.herdrCore.available
        ? `herdr-core: connected${backends.herdrCore.version ? ` (${backends.herdrCore.version})` : ""} · ${backends.herdrCore.terminals} ${backends.herdrCore.terminals === 1 ? "terminal" : "terminals"}${backends.herdrCore.remoteTerminals && backends.herdrCore.remoteTerminals > 0 ? ` (+${backends.herdrCore.remoteTerminals} remote)` : ""}`
        : `herdr-core: unavailable${backends.herdrCore.error ? ` (${backends.herdrCore.error})` : ""}`
    : null;
  const rexLine = backends.rex
    ? !backends.rex.enabled
      ? "Rex (Experimental): disabled"
      : backends.rex.available
        ? `Rex (Experimental): connected${backends.rex.version ? ` (${backends.rex.version})` : ""} · ${backends.rex.sessions} ${backends.rex.sessions === 1 ? "session" : "sessions"}${backends.rex.remoteSessions && backends.rex.remoteSessions > 0 ? ` (+${backends.rex.remoteSessions} remote)` : ""}`
        : `Rex (Experimental): unavailable${backends.rex.error ? ` (${backends.rex.error})` : ""}`
    : null;
  const tmuxLine = !backends.tmux.enabled
    ? "tmux: disabled"
    : backends.tmux.available
      ? `tmux: available${backends.tmux.version ? ` (${backends.tmux.version})` : ""} · ${backends.tmux.sessions} ${backends.tmux.sessions === 1 ? "session" : "sessions"}`
      : `tmux: unavailable${backends.tmux.error ? ` (${backends.tmux.error})` : ""}`;
  return [`Backend mode: ${modeLabel}`, ...(hcLine ? [hcLine] : []), ...(rexLine ? [rexLine] : []), tmuxLine];
}

/** Warn when Paseo daemon usage polling is not explicitly disabled in config.json. */
export function usageGuardBanner(guard: PaseoUsageGuard | undefined): string | null {
  if (!guard || guard.safe) return null;
  const base = guard.warning ?? 'Paseo daemon usage polling is active by default. Set "daemon": { "usage": { "enabled": false } } in your Paseo config.json.';
  return `${base} (${guard.configPath})`;
}

/** The text "Copy diagnostics" puts on the clipboard (and shows when the clipboard isn't available). */
export function diagnosticsText(diagnostics: Diagnostics): string {
  return JSON.stringify(diagnostics, null, 2);
}
