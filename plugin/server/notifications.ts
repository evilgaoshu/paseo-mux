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
import type { AgentSessionRef, AgentStatus, BlockedOn } from "./backend/protocol.js";
import { sameRef } from "./binding.js";
import { backendKindOfTerminalId, type LivePaneIdentity, type SameSession } from "./finished-unseen-identity.js";
import { createLogger, extractErrorCode } from "./log.js";

const log = createLogger("notify");

export const MAX_NOTIFICATION_KEY_LENGTH = 128;
export const MAX_NOTIFICATION_TITLE_LENGTH = 160;
export const MAX_NOTIFICATION_BODY_LENGTH = 500;

export interface NotifyPaneInput {
  terminalId: string;
  paneId?: string | null;
  sessionRef: AgentSessionRef | null;
  status: AgentStatus;
  /** What a `blocked` pane waits for. Wording only: it never affects the key or whether to send. Absent = unknown. */
  blockedOn?: BlockedOn | null;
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
  /** Which refs name one session ({@link sameRef} by default). */
  sameSession?: SameSession;
}

export interface MuxNotifier {
  /**
   * Observe one pane snapshot after `FinishedUnseenStore.observePane` has run.
   * Advances the per-pane baseline synchronously and dispatches a Paseo native notification on
   * qualifying `blocked` or `finished` transitions. Returns `true` iff a notification was dispatched.
   */
  observePane(input: NotifyPaneInput): boolean;
  /**
   * Prune baselines for panes that have disappeared on healthy backends/reachable remote groups
   * (mirroring `FinishedUnseenStore.prune` so backend outages do not wipe baselines) and mark those
   * healthy, non-stale scopes as baselined so panes first appearing `blocked` later at runtime can
   * trigger a confirmed approval notification.
   */
  prune(liveAgents: Iterable<LivePaneIdentity>, healthyBackends: ReadonlySet<BackendKind> | "all"): void;
  /** Clear all per-pane baselines and baselined scope state so re-enabling notifications establishes fresh baselines without retroactive firing. */
  reset(): void;
}

interface NotifierBaseline {
  sessionRef: AgentSessionRef | null;
  agentKind: string | null;
  status: AgentStatus;
  /**
   * True when a pane was first observed already `blocked` inside an already-baselined scope and
   * requires a second consecutive `blocked` sample before sending one approval notification.
   */
  pendingBlockedConfirm: boolean;
  stateChangeSeq: number | null;
  observedAt: number | null;
  paseoAgentId: string | null;
}

const ALL_LOCAL_BACKENDS: readonly BackendKind[] = ["herdr-core", "rex", "tmux"];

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

/** Fixed wording only: never question or option text, commands or tool input. */
const FINISHED_COPY = { suffix: " finished", lead: "Turn completed" };
const BLOCKED_COPY: Readonly<Record<BlockedOn, { suffix: string; lead: string }>> = {
  approval: { suffix: " needs approval", lead: "Waiting for approval" },
  question: { suffix: " has a question", lead: "Waiting for an answer" },
};
/** Also true for a sign-in or a dialog that was not recognised. */
const BLOCKED_UNKNOWN_COPY = { suffix: " needs you", lead: "Waiting for you" };

function notificationCopy(input: NotifyPaneInput, kind: MuxNotificationKind): { suffix: string; lead: string } {
  if (kind === "finished") return FINISHED_COPY;
  return input.blockedOn ? BLOCKED_COPY[input.blockedOn] : BLOCKED_UNKNOWN_COPY;
}

function buildNotificationTitle(input: NotifyPaneInput, kind: MuxNotificationKind): string {
  const label =
    cleanTitle(oneLine(input.title)) ??
    oneLine(input.name) ??
    oneLine(input.harness) ??
    oneLine(input.agentKind) ??
    oneLine(input.terminalId) ??
    "Mux agent";
  const { suffix } = notificationCopy(input, kind);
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
  const { lead } = notificationCopy(input, kind);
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
  const baselinedLocalBackends = new Set<BackendKind>();
  let baselinedAllLocal = false;
  const baselinedRemoteGroups = new Set<string>();
  const staleLocalSincePrune = new Set<BackendKind>();
  let sawAnyStaleLocalSincePrune = false;
  const staleRemoteSincePrune = new Set<string>();

  const isScopeBaselined = (terminalId: string): boolean => {
    const group = remoteGroupOf(terminalId);
    if (group !== null) return baselinedRemoteGroups.has(group);
    const backend = backendKindOfTerminalId(terminalId);
    if (backend !== undefined) return baselinedLocalBackends.has(backend);
    return baselinedAllLocal;
  };

  const observePane = (input: NotifyPaneInput): boolean => {
    if (input.plain || !input.terminalId) return false;
    if (input.stale) {
      const group = remoteGroupOf(input.terminalId);
      if (group !== null) {
        staleRemoteSincePrune.add(group);
      } else {
        sawAnyStaleLocalSincePrune = true;
        const backend = backendKindOfTerminalId(input.terminalId);
        if (backend !== undefined) staleLocalSincePrune.add(backend);
      }
      return false;
    }
    const { terminalId, sessionRef, status } = input;
    const agentKind = input.agentKind || null;
    const stateChangeSeq = finiteOrNull(input.stateChangeSeq);
    const observedAt = finiteOrNull(input.observedAt);
    const prev = baselines.get(terminalId);

    const fresh = (pendingBlockedConfirm = false): NotifierBaseline => ({
      sessionRef,
      agentKind,
      status,
      pendingBlockedConfirm,
      stateChangeSeq,
      observedAt,
      paseoAgentId: input.paseoAgentId ?? null,
    });

    // First sight of this terminal:
    // - Before its scope has completed an initial healthy baseline sample (startup, backend recovery,
    //   first remote host connect, or after `reset()`), establish baseline only and never notify.
    // - Once its scope is baselined, a newly appearing pane first seen `blocked` arms a one-time
    //   confirmation so two consecutive `blocked` samples send one approval notification.
    if (!prev) {
      const effectiveAgentId = input.paseoAgentId ?? null;
      const shouldConfirmBlocked =
        status === "blocked" &&
        isScopeBaselined(terminalId) &&
        input.notificationsEnabled &&
        !isViewing?.(terminalId, effectiveAgentId) &&
        !isHandledByHost?.(terminalId, "blocked", effectiveAgentId);
      baselines.set(terminalId, fresh(shouldConfirmBlocked));
      if (shouldConfirmBlocked) {
        log.debug("notification_blocked_armed", { terminalId, agentKind });
      }
      return false;
    }

    // Session or agent-kind switch: reset baseline without emitting a stale transition.
    if ((prev.sessionRef !== null && !(options.sameSession ?? sameRef)(prev.sessionRef, sessionRef)) || kindsDiffer(prev.agentKind, agentKind)) {
      baselines.set(terminalId, fresh(false));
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
    // `unknown` never proves a state change: preserve the last definite status (and any pending
    // confirmation) while still advancing sequence/metadata fields.
    const nextStatus: AgentStatus = status === "unknown" ? prev.status : status;
    const nextPendingBlockedConfirm = status === "unknown" ? prev.pendingBlockedConfirm : false;
    const next: NotifierBaseline = {
      sessionRef,
      agentKind: agentKind ?? prev.agentKind,
      status: nextStatus,
      pendingBlockedConfirm: nextPendingBlockedConfirm,
      stateChangeSeq: stateChangeSeq ?? prev.stateChangeSeq,
      observedAt: observedAt ?? prev.observedAt,
      paseoAgentId: effectiveAgentId,
    };

    let kind: MuxNotificationKind | null = null;
    if (status === "blocked" && (prev.status !== "blocked" || prev.pendingBlockedConfirm)) {
      kind = "blocked";
    } else if (input.newlyFinishedUnseen && (status === "idle" || status === "done")) {
      kind = "finished";
    }

    // Always advance baseline before checking suppression flags so re-enabling notifications, leaving
    // a chat, or closing a live session never triggers a retroactive notification storm.
    baselines.set(terminalId, next);

    if (!kind) return false;
    if (!input.notificationsEnabled) {
      log.debug(
        "notification_suppressed",
        { kind, terminalId, reason: "disabled" },
        { key: `suppressed:disabled:${kind}:${terminalId}` },
      );
      return false;
    }
    if (isViewing?.(terminalId, effectiveAgentId)) {
      log.debug(
        "notification_suppressed",
        { kind, terminalId, reason: "viewing" },
        { key: `suppressed:viewing:${kind}:${terminalId}` },
      );
      return false;
    }
    if (isHandledByHost?.(terminalId, kind, effectiveAgentId)) {
      log.debug(
        "notification_suppressed",
        { kind, terminalId, reason: "handled_by_host" },
        { key: `suppressed:handled_by_host:${kind}:${terminalId}` },
      );
      return false;
    }
    if (!send) {
      log.debug(
        "notification_suppressed",
        { kind, terminalId, reason: "no_sender" },
        { key: `suppressed:no_sender:${kind}:${terminalId}` },
      );
      return false;
    }

    const payload = buildNotificationPayload(input, kind, effectiveAgentId);
    const resolvedAgentKind = next.agentKind;
    try {
      void Promise.resolve(send(payload)).catch((err) => {
        const errorCode = extractErrorCode(err);
        log.warn(
          "notification_send_failed",
          { kind, terminalId, errorCode },
          { key: `send_failed:${kind}:${errorCode}` },
        );
        return undefined;
      });
    } catch (err) {
      const errorCode = extractErrorCode(err);
      log.warn(
        "notification_send_failed",
        { kind, terminalId, errorCode },
        { key: `send_failed:${kind}:${errorCode}` },
      );
      return false;
    }
    log.info("notification_dispatched", { kind, terminalId, agentKind: resolvedAgentKind });
    return true;
  };

  const prune = (
    liveAgents: Iterable<LivePaneIdentity>,
    healthyBackends: ReadonlySet<BackendKind> | "all",
  ): void => {
    const allLiveTerminals = new Set<string>();
    const liveRemoteGroups = new Set<string>();
    const staleLocalBackends = new Set<BackendKind>(staleLocalSincePrune);
    const staleRemoteGroups = new Set<string>(staleRemoteSincePrune);
    let anyStaleLocal = sawAnyStaleLocalSincePrune;

    staleLocalSincePrune.clear();
    staleRemoteSincePrune.clear();
    sawAnyStaleLocalSincePrune = false;

    for (const agent of liveAgents) {
      if (!agent.terminalId) continue;
      allLiveTerminals.add(agent.terminalId);
      const group = remoteGroupOf(agent.terminalId);
      if (group) {
        liveRemoteGroups.add(group);
        if (agent.stale) staleRemoteGroups.add(group);
      } else if (agent.stale) {
        anyStaleLocal = true;
        const backend = backendKindOfTerminalId(agent.terminalId);
        if (backend !== undefined) staleLocalBackends.add(backend);
      }
    }
    const isBackendHealthy = (backend: BackendKind | undefined): boolean =>
      healthyBackends === "all" || (backend !== undefined && healthyBackends.has(backend));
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
    if (healthyBackends === "all") {
      for (const backend of ALL_LOCAL_BACKENDS) {
        if (!staleLocalBackends.has(backend)) {
          baselinedLocalBackends.add(backend);
        }
      }
      if (!anyStaleLocal) {
        baselinedAllLocal = true;
      }
    } else {
      for (const backend of healthyBackends) {
        if (!staleLocalBackends.has(backend)) {
          baselinedLocalBackends.add(backend);
        }
      }
    }
    for (const group of liveRemoteGroups) {
      if (staleRemoteGroups.has(group)) continue;
      if (isBackendHealthy(backendKindOfTerminalId(group))) {
        baselinedRemoteGroups.add(group);
      }
    }
  };

  const reset = (): void => {
    baselines.clear();
    baselinedLocalBackends.clear();
    baselinedAllLocal = false;
    baselinedRemoteGroups.clear();
    staleLocalSincePrune.clear();
    sawAnyStaleLocalSincePrune = false;
    staleRemoteSincePrune.clear();
  };

  return { observePane, prune, reset };
}
