import type {
  ApprovalStats,
  DedupStats,
  DeliveryStats,
  HookStatusStats,
  ObservabilityDiagnostics,
  RecentFreeze,
  SessionRefLayerCounts,
  SessionRefStats,
  SessionStats,
  StatePollerMode,
  TranscriptStats,
  UnseenStats,
  UnseenTriggerCounts,
} from "../shared/observability.js";

export type DeliveryOutcome =
  | "accepted"
  | "not_written"
  | "written_not_submitted"
  | "delivery_uncertain";

export type DedupOutcome =
  | "merged"
  | "kept_tty_null"
  | "kept_probe_timeout"
  | "kept_probe_error"
  | "kept_identity_mismatch";

export type SessionRefLayer = keyof SessionRefLayerCounts;

export type TranscriptEventKind =
  | "unsafe"
  | "oversized"
  | "parse_error"
  | "scan_budget_hit"
  | "deferred_attach_failed"
  | "bind_fallback_flush";

export type UnseenTriggerKind = keyof UnseenTriggerCounts;

export type ApprovalHookDecisionOutcome = "allow" | "deny" | "uncertain";

export type ApprovalHookConfirmationOutcome = "confirmed" | "unconfirmed" | "contradicted";

export interface FreezeRecordInput {
  paneId: string;
  adapter: string;
  reason: string;
  at?: string;
}

export interface ObservabilityLiveInput {
  sessions?: {
    active: number;
    readonly: number;
    connected: number;
    disconnected: number;
  };
  unseen?: {
    pollerMode?: StatePollerMode;
    activeViewerLeases: number;
    activeSubscriptionLeases: number;
    unseenCount: number;
    negativeCacheSize: number;
  };
}

export const MAX_RECENT_FREEZES = 10;
export const MAX_REASON_MAP_KEYS = 32;

const SAFE_CODE_RE = /^[a-z0-9][a-z0-9_.:-]{0,47}$/i;
const SAFE_ADAPTER_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const SAFE_PANE_ID_RE = /^(?:%\d+|[a-z]{2,8}:[a-z0-9_.:/@%-]{1,54}|[a-z0-9][a-z0-9_-]{0,31})$/i;
const SAFE_ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;

function safeNonNegInt(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function incrementBoundedCodeMap(map: Map<string, number>, code: string | undefined): void {
  if (typeof code !== "string" || !SAFE_CODE_RE.test(code)) return;
  const current = map.get(code);
  if (current !== undefined) {
    map.set(code, current + 1);
    return;
  }
  if (map.size >= MAX_REASON_MAP_KEYS) return;
  map.set(code, 1);
}

function mapToRecord(map: ReadonlyMap<string, number>): Record<string, number> | undefined {
  if (map.size === 0) return undefined;
  const out: Record<string, number> = {};
  for (const [k, v] of map) out[k] = v;
  return out;
}

export class ObservabilityStore {
  private delivery = {
    accepted: 0,
    notWritten: 0,
    writtenNotSubmitted: 0,
    deliveryUncertain: 0,
  };
  private deliveryByReason = new Map<string, number>();

  private freezes = 0;
  private transientDisconnects = 0;
  private recentFreezes: RecentFreeze[] = [];

  private dedup: DedupStats = {
    merged: 0,
    keptTtyNull: 0,
    keptProbeTimeout: 0,
    keptProbeError: 0,
    keptIdentityMismatch: 0,
    partialListFailures: 0,
    rexRemoteEvictions: 0,
  };

  private sessionRefLayers: SessionRefLayerCounts = {
    hook: 0,
    pidRef: 0,
    liveResume: 0,
    argv: 0,
    pidId: 0,
    fallback: 0,
  };
  private sessionRefMisses = new Map<string, number>();

  private transcript: TranscriptStats = {
    unusableUnsafe: 0,
    unusableOversized: 0,
    parseErrors: 0,
    scanBudgetHits: 0,
    deferredAttachFailures: 0,
    bindFallbackFlushes: 0,
  };

  private negativeCacheHits = 0;
  private unseenTriggers: UnseenTriggerCounts = {
    statusCompleted: 0,
    seqCompleted: 0,
    assistantCompleted: 0,
    markTurnCompleted: 0,
  };

  private approvalBlindCards = 0;
  private approvalDegradedByReason = new Map<string, number>();
  private approvalScreenRefusals = 0;
  private approvalScreenRefusalsByCode = new Map<string, number>();
  private approvalHookRequests = 0;
  private approvalHookDecisions = { allow: 0, deny: 0, uncertain: 0 };
  private approvalHookFallbacks = 0;
  private approvalHookFallbacksByReason = new Map<string, number>();
  private approvalHookConfirmations = { confirmed: 0, unconfirmed: 0, contradicted: 0 };

  private hookStatusApplied = 0;
  private hookStatusFallbacks = 0;
  private hookStatusFallbacksByReason = new Map<string, number>();
  private hookValidationRejections = new Map<string, number>();
  private hookSustainedDisagreements = new Map<string, number>();

  recordDelivery(outcome: DeliveryOutcome, reason?: string): void {
    switch (outcome) {
      case "accepted":
        this.delivery.accepted += 1;
        break;
      case "not_written":
        this.delivery.notWritten += 1;
        break;
      case "written_not_submitted":
        this.delivery.writtenNotSubmitted += 1;
        break;
      case "delivery_uncertain":
        this.delivery.deliveryUncertain += 1;
        break;
    }
    if (reason !== undefined) {
      incrementBoundedCodeMap(this.deliveryByReason, reason);
    }
  }

  recordFreeze(entry: FreezeRecordInput): void {
    this.freezes += 1;
    const paneId = typeof entry.paneId === "string" && SAFE_PANE_ID_RE.test(entry.paneId) ? entry.paneId : "unknown";
    const adapter =
      typeof entry.adapter === "string" && SAFE_ADAPTER_RE.test(entry.adapter) ? entry.adapter : "unknown";
    const reason = typeof entry.reason === "string" && SAFE_CODE_RE.test(entry.reason) ? entry.reason : "unknown";
    const at =
      typeof entry.at === "string" && SAFE_ISO_TIMESTAMP_RE.test(entry.at)
        ? entry.at
        : new Date().toISOString();
    this.recentFreezes.push({ at, paneId, adapter, reason });
    while (this.recentFreezes.length > MAX_RECENT_FREEZES) {
      this.recentFreezes.shift();
    }
  }

  recordTransientDisconnect(): void {
    this.transientDisconnects += 1;
  }

  recordDedup(outcome: DedupOutcome): void {
    switch (outcome) {
      case "merged":
        this.dedup.merged += 1;
        break;
      case "kept_tty_null":
        this.dedup.keptTtyNull += 1;
        break;
      case "kept_probe_timeout":
        this.dedup.keptProbeTimeout += 1;
        break;
      case "kept_probe_error":
        this.dedup.keptProbeError += 1;
        break;
      case "kept_identity_mismatch":
        this.dedup.keptIdentityMismatch += 1;
        break;
    }
  }

  recordPartialListFailure(): void {
    this.dedup.partialListFailures += 1;
  }

  recordRexRemoteEviction(): void {
    this.dedup.rexRemoteEvictions += 1;
  }

  recordSessionRefHit(layer: SessionRefLayer): void {
    this.sessionRefLayers[layer] += 1;
  }

  recordSessionRefMiss(reason: string): void {
    incrementBoundedCodeMap(this.sessionRefMisses, reason);
  }

  recordTranscriptEvent(kind: TranscriptEventKind, delta = 1): void {
    const inc = typeof delta === "number" && Number.isSafeInteger(delta) && delta > 0 ? delta : 0;
    if (inc === 0) return;
    switch (kind) {
      case "unsafe":
        this.transcript.unusableUnsafe += inc;
        break;
      case "oversized":
        this.transcript.unusableOversized += inc;
        break;
      case "parse_error":
        this.transcript.parseErrors += inc;
        break;
      case "scan_budget_hit":
        this.transcript.scanBudgetHits += inc;
        break;
      case "deferred_attach_failed":
        this.transcript.deferredAttachFailures += inc;
        break;
      case "bind_fallback_flush":
        this.transcript.bindFallbackFlushes += inc;
        break;
    }
  }

  recordUnseenTrigger(trigger: UnseenTriggerKind): void {
    this.unseenTriggers[trigger] += 1;
  }

  recordNegativeCacheHit(): void {
    this.negativeCacheHits += 1;
  }

  recordApprovalDegraded(reason: string, isBlindCard = false): void {
    if (isBlindCard) this.approvalBlindCards += 1;
    incrementBoundedCodeMap(this.approvalDegradedByReason, reason);
  }

  recordApprovalScreenRefusal(code: string): void {
    this.approvalScreenRefusals += 1;
    incrementBoundedCodeMap(this.approvalScreenRefusalsByCode, code);
  }

  recordApprovalHookRequest(): void {
    this.approvalHookRequests += 1;
  }

  recordApprovalHookDecision(outcome: ApprovalHookDecisionOutcome): void {
    this.approvalHookDecisions[outcome] += 1;
  }

  recordApprovalHookFallback(reason: string): void {
    this.approvalHookFallbacks += 1;
    incrementBoundedCodeMap(this.approvalHookFallbacksByReason, reason);
  }

  recordApprovalHookConfirmation(outcome: ApprovalHookConfirmationOutcome): void {
    this.approvalHookConfirmations[outcome] += 1;
  }

  recordHookStatusApplied(): void {
    this.hookStatusApplied += 1;
  }

  recordHookStatusFallback(reason?: string): void {
    this.hookStatusFallbacks += 1;
    if (reason !== undefined) {
      incrementBoundedCodeMap(this.hookStatusFallbacksByReason, reason);
    }
  }

  recordHookValidationRejection(reason: string): void {
    incrementBoundedCodeMap(this.hookValidationRejections, reason);
  }

  recordHookSustainedDisagreement(category: string): void {
    incrementBoundedCodeMap(this.hookSustainedDisagreements, category);
  }

  reset(): void {
    this.delivery = {
      accepted: 0,
      notWritten: 0,
      writtenNotSubmitted: 0,
      deliveryUncertain: 0,
    };
    this.deliveryByReason.clear();
    this.freezes = 0;
    this.transientDisconnects = 0;
    this.recentFreezes = [];
    this.dedup = {
      merged: 0,
      keptTtyNull: 0,
      keptProbeTimeout: 0,
      keptProbeError: 0,
      keptIdentityMismatch: 0,
      partialListFailures: 0,
      rexRemoteEvictions: 0,
    };
    this.sessionRefLayers = {
      hook: 0,
      pidRef: 0,
      liveResume: 0,
      argv: 0,
      pidId: 0,
      fallback: 0,
    };
    this.sessionRefMisses.clear();
    this.transcript = {
      unusableUnsafe: 0,
      unusableOversized: 0,
      parseErrors: 0,
      scanBudgetHits: 0,
      deferredAttachFailures: 0,
      bindFallbackFlushes: 0,
    };
    this.negativeCacheHits = 0;
    this.unseenTriggers = {
      statusCompleted: 0,
      seqCompleted: 0,
      assistantCompleted: 0,
      markTurnCompleted: 0,
    };
    this.approvalBlindCards = 0;
    this.approvalDegradedByReason.clear();
    this.approvalScreenRefusals = 0;
    this.approvalScreenRefusalsByCode.clear();
    this.approvalHookRequests = 0;
    this.approvalHookDecisions = { allow: 0, deny: 0, uncertain: 0 };
    this.approvalHookFallbacks = 0;
    this.approvalHookFallbacksByReason.clear();
    this.approvalHookConfirmations = { confirmed: 0, unconfirmed: 0, contradicted: 0 };
    this.hookStatusApplied = 0;
    this.hookStatusFallbacks = 0;
    this.hookStatusFallbacksByReason.clear();
    this.hookValidationRejections.clear();
    this.hookSustainedDisagreements.clear();
  }

  snapshot(live?: ObservabilityLiveInput): ObservabilityDiagnostics | undefined {
    const out: ObservabilityDiagnostics = {};

    const hasDelivery =
      this.delivery.accepted > 0 ||
      this.delivery.notWritten > 0 ||
      this.delivery.writtenNotSubmitted > 0 ||
      this.delivery.deliveryUncertain > 0 ||
      this.deliveryByReason.size > 0;
    if (hasDelivery) {
      const byReason = mapToRecord(this.deliveryByReason);
      const delivery: DeliveryStats = {
        ...this.delivery,
        ...(byReason ? { byReason } : {}),
      };
      out.delivery = delivery;
    }

    const liveActive = safeNonNegInt(live?.sessions?.active);
    const liveReadonly = safeNonNegInt(live?.sessions?.readonly);
    const liveConnected = safeNonNegInt(live?.sessions?.connected);
    const liveDisconnected = safeNonNegInt(live?.sessions?.disconnected);
    const hasSessions =
      this.freezes > 0 ||
      this.transientDisconnects > 0 ||
      this.recentFreezes.length > 0 ||
      liveActive > 0 ||
      liveReadonly > 0 ||
      liveConnected > 0 ||
      liveDisconnected > 0;
    if (hasSessions) {
      const sessions: SessionStats = {
        active: liveActive,
        readonly: liveReadonly,
        connected: liveConnected,
        disconnected: liveDisconnected,
        freezes: this.freezes,
        transientDisconnects: this.transientDisconnects,
        ...(this.recentFreezes.length > 0
          ? { recentFreezes: this.recentFreezes.map((entry) => ({ ...entry })) }
          : {}),
      };
      out.sessions = sessions;
    }

    const hasDedup =
      this.dedup.merged > 0 ||
      this.dedup.keptTtyNull > 0 ||
      this.dedup.keptProbeTimeout > 0 ||
      this.dedup.keptProbeError > 0 ||
      this.dedup.keptIdentityMismatch > 0 ||
      this.dedup.partialListFailures > 0 ||
      this.dedup.rexRemoteEvictions > 0;
    if (hasDedup) {
      out.dedup = { ...this.dedup };
    }

    const hasSessionRef =
      this.sessionRefLayers.hook > 0 ||
      this.sessionRefLayers.pidRef > 0 ||
      this.sessionRefLayers.liveResume > 0 ||
      this.sessionRefLayers.argv > 0 ||
      this.sessionRefLayers.pidId > 0 ||
      this.sessionRefLayers.fallback > 0 ||
      this.sessionRefMisses.size > 0;
    if (hasSessionRef) {
      const misses = mapToRecord(this.sessionRefMisses);
      const sessionRef: SessionRefStats = {
        resolvedByLayer: { ...this.sessionRefLayers },
        ...(misses ? { misses } : {}),
      };
      out.sessionRef = sessionRef;
    }

    const hasTranscript =
      this.transcript.unusableUnsafe > 0 ||
      this.transcript.unusableOversized > 0 ||
      this.transcript.parseErrors > 0 ||
      this.transcript.scanBudgetHits > 0 ||
      this.transcript.deferredAttachFailures > 0 ||
      this.transcript.bindFallbackFlushes > 0;
    if (hasTranscript) {
      out.transcript = { ...this.transcript };
    }

    const hasTriggers =
      this.unseenTriggers.statusCompleted > 0 ||
      this.unseenTriggers.seqCompleted > 0 ||
      this.unseenTriggers.assistantCompleted > 0 ||
      this.unseenTriggers.markTurnCompleted > 0;
    const hasUnseen = this.negativeCacheHits > 0 || hasTriggers || live?.unseen !== undefined;
    if (hasUnseen) {
      const unseen: UnseenStats = {
        ...(live?.unseen?.pollerMode ? { pollerMode: live.unseen.pollerMode } : {}),
        activeViewerLeases: safeNonNegInt(live?.unseen?.activeViewerLeases),
        activeSubscriptionLeases: safeNonNegInt(live?.unseen?.activeSubscriptionLeases),
        unseenCount: safeNonNegInt(live?.unseen?.unseenCount),
        negativeCacheHits: this.negativeCacheHits,
        negativeCacheSize: safeNonNegInt(live?.unseen?.negativeCacheSize),
        ...(hasTriggers ? { triggers: { ...this.unseenTriggers } } : {}),
      };
      out.unseen = unseen;
    }

    const hasApprovals =
      this.approvalBlindCards > 0 ||
      this.approvalDegradedByReason.size > 0 ||
      this.approvalScreenRefusals > 0 ||
      this.approvalScreenRefusalsByCode.size > 0 ||
      this.approvalHookRequests > 0 ||
      this.approvalHookDecisions.allow > 0 ||
      this.approvalHookDecisions.deny > 0 ||
      this.approvalHookDecisions.uncertain > 0 ||
      this.approvalHookFallbacks > 0 ||
      this.approvalHookFallbacksByReason.size > 0 ||
      this.approvalHookConfirmations.confirmed > 0 ||
      this.approvalHookConfirmations.unconfirmed > 0 ||
      this.approvalHookConfirmations.contradicted > 0;
    if (hasApprovals) {
      const degradedByReason = mapToRecord(this.approvalDegradedByReason);
      const refusalByCode = mapToRecord(this.approvalScreenRefusalsByCode);
      const fallbackByReason = mapToRecord(this.approvalHookFallbacksByReason);
      const approvals: ApprovalStats = {
        blindCards: this.approvalBlindCards,
        ...(degradedByReason ? { degradedByReason } : {}),
        screenRefusals: {
          total: this.approvalScreenRefusals,
          ...(refusalByCode ? { byCode: refusalByCode } : {}),
        },
        hookRequests: this.approvalHookRequests,
        hookDecisions: { ...this.approvalHookDecisions },
        hookFallbacks: {
          total: this.approvalHookFallbacks,
          ...(fallbackByReason ? { byReason: fallbackByReason } : {}),
        },
        hookConfirmations: { ...this.approvalHookConfirmations },
      };
      out.approvals = approvals;
    }

    const hasHookStatus =
      this.hookStatusApplied > 0 ||
      this.hookStatusFallbacks > 0 ||
      this.hookStatusFallbacksByReason.size > 0 ||
      this.hookValidationRejections.size > 0 ||
      this.hookSustainedDisagreements.size > 0;
    if (hasHookStatus) {
      const fallbacksByReason = mapToRecord(this.hookStatusFallbacksByReason);
      const validationRejections = mapToRecord(this.hookValidationRejections);
      const sustainedDisagreements = mapToRecord(this.hookSustainedDisagreements);
      const hookStatus: HookStatusStats = {
        applied: this.hookStatusApplied,
        fallbacks: this.hookStatusFallbacks,
        ...(fallbacksByReason ? { fallbacksByReason } : {}),
        ...(validationRejections ? { validationRejections } : {}),
        ...(sustainedDisagreements ? { sustainedDisagreements } : {}),
      };
      out.hookStatus = hookStatus;
    }

    return Object.keys(out).length > 0 ? out : undefined;
  }
}

export const observability = new ObservabilityStore();
