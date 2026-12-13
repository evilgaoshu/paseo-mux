import { createHash } from "node:crypto";
import type {
  PluginNotificationOpenTarget,
  PluginNotificationSendInput,
  PluginNotificationSendResult,
} from "@getpaseo/plugin/server";
import { cleanTitle } from "../shared/labels.js";
import {
  OVERVIEW_SCREEN_ID,
  buildOverviewFocusParams,
  type MuxNotificationKind,
} from "../shared/notifications.js";
import { remoteHostOf } from "../shared/remote.js";
import type { BackendKind } from "../shared/rpc.js";
import type { AgentSessionRef, AgentStatus } from "./backend/protocol.js";
import { sameRef } from "./binding.js";
import { backendKindOfTerminalId, type LivePaneIdentity } from "./finished-unseen.js";

export const MAX_NOTIFICATION_KEY_LENGTH = 128;
export const MAX_NOTIFICATION_TITLE_LENGTH = 160;
export const MAX_NOTIFICATION_BODY_LENGTH = 500;

export interface NotifyPaneInput {
  terminalId: string;
  paneId?: string | null;
  sessionRef: AgentSessionRef | null;
  status: AgentStatus;
  agentKind?: string | null;
  harness?: string | null;
  title?: string | null;
  name?: string | null;
  cwd?: string | null;
  paseoAgentId?: string | null;
  plain?: boolean;
  stateChangeSeq?: number | null;
  observedAt?: number | null;
  newlyFinishedUnseen: boolean;
  notificationsEnabled: boolean;
  /** True when the observation comes from stale/preserved overview data; must never fire notifications or mutate baselines. */
  stale?: boolean;
}

export interface MuxNotifierOptions {
  /** Paseo host notification sender (`server.notifications?.send.bind(server.notifications)`). */
  send?: (input: PluginNotificationSendInput) => Promise<PluginNotificationSendResult> | PluginNotificationSendResult | undefined;
  /** Active-viewer check wired to `FinishedUnseenStore.isViewing(terminalId, paseoAgentId)`. */
  isViewing?: (terminalId: string, paseoAgentId?: string | null) => boolean;
  /** Optional host-dedup check: return `true` when Paseo's native agent notification already covers this transition. */
  isHandledByHost?: (terminalId: string, kind: MuxNotificationKind, paseoAgentId?: string | null) => boolean;
}

export interface MuxNotifier {
  /**
   * Observe one pane snapshot after `FinishedUnseenStore.observePane` has run.
   * Advances the per-pane baseline synchronously and dispatches a Paseo native notification on
   * qualifying `blocked` or `finished` transitions. Returns `true` iff a notification was dispatched.
   */
  observePane(input: NotifyPaneInput): boolean;
  /**
   * Prune baselines for panes that have disappeared on healthy backends/reachable remote groups,
   * mirroring `FinishedUnseenStore.prune` so backend outages do not wipe baselines.
   */
  prune(liveAgents: Iterable<LivePaneIdentity>, healthyBackends: ReadonlySet<BackendKind> | "all"): void;
  /** Clear all per-pane baselines so re-enabling background notifications establishes fresh baselines without retroactive firing. */
  reset(): void;
}

interface NotifierBaseline {
  sessionRef: AgentSessionRef | null;
  agentKind: string | null;
  status: AgentStatus;
  stateChangeSeq: number | null;
  observedAt: number | null;
  paseoAgentId: string | null;
}

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function kindsDiffer(a: string | null | undefined, b: string | null | undefined): boolean {
  return Boolean(a) && Boolean(b) && a !== b;
}

function remoteGroupOf(terminalId: string): string | null {
  if (remoteHostOf(terminalId) === null) return null;
  return terminalId.slice(0, terminalId.indexOf("/"));
}

function oneLine(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  // eslint-disable-next-line no-control-regex
  const normalized = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\s]+/g, " ").trim();
  return normalized || undefined;
}

function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  if (maxLength <= 1) return text.slice(0, Math.max(0, maxLength));
  return `${text.slice(0, maxLength - 1).trimEnd()}…`;
}

function cwdBasename(cwd: string | null | undefined): string | undefined {
  const trimmed = oneLine(cwd);
  if (!trimmed) return undefined;
  const stripped = trimmed.replace(/[\\/]+$/, "");
  if (!stripped) return "/";
  const parts = stripped.split(/[\\/]/);
  const last = parts[parts.length - 1]?.trim();
  return last || undefined;
}

/**
 * Stable per-pane-and-state deduplication key strictly within Paseo's 1..128 character limit.
 * Long terminal IDs keep a truncated prefix plus a deterministic 16-char SHA-256 hex digest.
 */
export function buildNotificationKey(kind: MuxNotificationKind, terminalId: string): string {
  const raw = `mux:${kind}:${terminalId}`;
  if (raw.length <= MAX_NOTIFICATION_KEY_LENGTH) return raw;
  const digest = createHash("sha256").update(raw).digest("hex").slice(0, 16);
  const prefixLen = MAX_NOTIFICATION_KEY_LENGTH - 1 - digest.length;
  return `${raw.slice(0, prefixLen)}:${digest}`;
}

function buildNotificationTitle(input: NotifyPaneInput, kind: MuxNotificationKind): string {
  const label =
    cleanTitle(oneLine(input.title)) ??
    oneLine(input.name) ??
    oneLine(input.harness) ??
    oneLine(input.agentKind) ??
    oneLine(input.terminalId) ??
    "Mux agent";
  const suffix = kind === "blocked" ? " needs approval" : " finished";
  const maxLabelLen = MAX_NOTIFICATION_TITLE_LENGTH - suffix.length;
  return `${truncateText(label, maxLabelLen)}${suffix}`;
}

function buildNotificationBody(input: NotifyPaneInput, kind: MuxNotificationKind): string {
  const parts: string[] = [];
  const folder = cwdBasename(input.cwd);
  const tool = oneLine(input.harness) ?? oneLine(input.agentKind);
  const remoteHost = remoteHostOf(input.terminalId);
  if (folder) parts.push(folder);
  if (tool && tool !== folder) parts.push(tool);
  if (remoteHost) parts.push(remoteHost);
  const lead = kind === "blocked" ? "Waiting for approval" : "Turn completed";
  const text = parts.length > 0 ? `${lead} in ${parts.join(" · ")}` : lead;
  return truncateText(text, MAX_NOTIFICATION_BODY_LENGTH);
}

function buildNotificationPayload(
  input: NotifyPaneInput,
  kind: MuxNotificationKind,
  effectiveAgentId: string | null,
): PluginNotificationSendInput {
  const isLocal = remoteHostOf(input.terminalId) === null;
  const localAgentId = isLocal && effectiveAgentId?.trim() ? effectiveAgentId.trim() : undefined;
  const paneId = input.paneId?.trim() || undefined;
  const open: PluginNotificationOpenTarget = localAgentId
    ? { type: "agent", agentId: localAgentId }
    : {
        type: "screen",
        screenId: OVERVIEW_SCREEN_ID,
        params: buildOverviewFocusParams(input.terminalId, kind),
      };
  return {
    key: buildNotificationKey(kind, input.terminalId),
    title: buildNotificationTitle(input, kind),
    body: buildNotificationBody(input, kind),
    open,
    data: {
      kind,
      terminalId: input.terminalId,
      ...(localAgentId ? { agentId: localAgentId } : {}),
      ...(paneId ? { paneId } : {}),
    },
  };
}

export function createMuxNotifier(options: MuxNotifierOptions = {}): MuxNotifier {
  const send = options.send;
  const isViewing = options.isViewing;
  const isHandledByHost = options.isHandledByHost;
  const baselines = new Map<string, NotifierBaseline>();

  const observePane = (input: NotifyPaneInput): boolean => {
    if (input.plain || !input.terminalId || input.stale) return false;
    const { terminalId, sessionRef, status } = input;
    const agentKind = input.agentKind || null;
    const stateChangeSeq = finiteOrNull(input.stateChangeSeq);
    const observedAt = finiteOrNull(input.observedAt);
    const prev = baselines.get(terminalId);

    const fresh = (): NotifierBaseline => ({
      sessionRef,
      agentKind,
      status,
      stateChangeSeq,
      observedAt,
      paseoAgentId: input.paseoAgentId ?? null,
    });

    // Startup suppression: first sight establishes baseline only and never notifies.
    if (!prev) {
      baselines.set(terminalId, fresh());
      return false;
    }

    // Session or agent-kind switch: reset baseline without emitting a stale transition.
    if ((prev.sessionRef !== null && !sameRef(prev.sessionRef, sessionRef)) || kindsDiffer(prev.agentKind, agentKind)) {
      baselines.set(terminalId, fresh());
      return false;
    }

    // Out-of-order protection: ignore older snapshots so they cannot roll back the baseline or double-fire.
    if (
      stateChangeSeq !== null &&
      prev.stateChangeSeq !== null &&
      stateChangeSeq < prev.stateChangeSeq &&
      (observedAt === null || prev.observedAt === null || observedAt < prev.observedAt)
    ) {
      return false;
    }

    const effectiveAgentId = input.paseoAgentId !== undefined ? input.paseoAgentId : prev.paseoAgentId;
    const next: NotifierBaseline = {
      sessionRef,
      agentKind: agentKind ?? prev.agentKind,
      status,
      stateChangeSeq: stateChangeSeq ?? prev.stateChangeSeq,
      observedAt: observedAt ?? prev.observedAt,
      paseoAgentId: effectiveAgentId,
    };

    let kind: MuxNotificationKind | null = null;
    if (prev.status !== "blocked" && status === "blocked") {
      kind = "blocked";
    } else if (input.newlyFinishedUnseen && (status === "idle" || status === "done")) {
      kind = "finished";
    }

    // Always advance baseline before checking suppression flags so re-enabling notifications, leaving
    // a chat, or closing a live session never triggers a retroactive notification storm.
    baselines.set(terminalId, next);

    if (!kind) return false;
    if (!input.notificationsEnabled) return false;
    if (isViewing?.(terminalId, effectiveAgentId)) return false;
    if (isHandledByHost?.(terminalId, kind, effectiveAgentId)) return false;
    if (!send) return false;

    const payload = buildNotificationPayload(input, kind, effectiveAgentId);
    try {
      void Promise.resolve(send(payload)).catch(() => undefined);
    } catch {
      return false;
    }
    return true;
  };

  const prune = (
    liveAgents: Iterable<LivePaneIdentity>,
    healthyBackends: ReadonlySet<BackendKind> | "all",
  ): void => {
    const allLiveTerminals = new Set<string>();
    const liveRemoteGroups = new Set<string>();
    for (const agent of liveAgents) {
      if (!agent.terminalId) continue;
      allLiveTerminals.add(agent.terminalId);
      const group = remoteGroupOf(agent.terminalId);
      if (group) liveRemoteGroups.add(group);
    }
    const mayPrune = (terminalId: string): boolean => {
      if (healthyBackends !== "all") {
        const backend = backendKindOfTerminalId(terminalId);
        if (backend === undefined || !healthyBackends.has(backend)) return false;
      }
      const group = remoteGroupOf(terminalId);
      return group === null || liveRemoteGroups.has(group);
    };
    for (const terminalId of baselines.keys()) {
      if (mayPrune(terminalId) && !allLiveTerminals.has(terminalId)) {
        baselines.delete(terminalId);
      }
    }
  };

  const reset = (): void => {
    baselines.clear();
  };

  return { observePane, prune, reset };
}
