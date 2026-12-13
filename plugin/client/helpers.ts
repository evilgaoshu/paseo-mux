import { cleanTitle } from "../shared/labels.js";
import type { OverviewAgent, PaneAgentStatus } from "../shared/rpc.js";
import type { FlatAgent, PaneFilter } from "./view.js";
import { agoText, cacheSpeech, spoken, stateDurationSpeech, type CacheState } from "./time.js";
import { paneText, plainState, tabText, workspaceText } from "./helpers-place.js";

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
} from "../shared/remote.js";

// Re-exports retained for ratcheted client modules (home.tsx, overview.tsx, settings.tsx, ui/pane-sheet.tsx, ui/remote-hosts.ts, view.ts).
export { backendLabel, backendOf, diagnosticsText, usageGuardBanner } from "./helpers-backend.js";
export { companionNotice, isLocalPiAgent, offersPiInputEnable, showCompanionBanner, type CompanionNotice } from "./helpers-companion.js";
export {
  archiveDuplicatesLabel,
  archiveFailureMessage,
  duplicateArchiveSkippedMessage,
  duplicateChatsToArchive,
  freshDuplicatesToArchive,
  paneCloseToast,
} from "./helpers-pane-actions.js";
export { compactHomePath, deriveProject, paneText, plainState, tabText, workspaceText, type DerivedProject } from "./helpers-place.js";
export { rowActions, type RemoteHostTargetState } from "./helpers-row-actions.js";
