import { z } from "zod";

/**
 * Privacy-safe observability diagnostics schemas shared between server and client.
 * Pure Zod definitions only: no Node built-ins and no server imports (`test/shared-bundle-purity.test.ts`).
 */

const nonNegInt = () => z.number().int().nonnegative();

export const deliveryStatsSchema = z.object({
  accepted: nonNegInt(),
  notWritten: nonNegInt(),
  writtenNotSubmitted: nonNegInt(),
  deliveryUncertain: nonNegInt(),
  byReason: z.record(z.string(), nonNegInt()).optional(),
});
export type DeliveryStats = z.infer<typeof deliveryStatsSchema>;

export const recentFreezeSchema = z.object({
  at: z.string().max(40),
  paneId: z.string().min(1).max(64),
  adapter: z.string().min(1).max(32),
  reason: z.string().min(1).max(48),
});
export type RecentFreeze = z.infer<typeof recentFreezeSchema>;

export const sessionStatsSchema = z.object({
  active: nonNegInt(),
  readonly: nonNegInt(),
  connected: nonNegInt(),
  disconnected: nonNegInt(),
  freezes: nonNegInt(),
  transientDisconnects: nonNegInt(),
  recentFreezes: z.array(recentFreezeSchema).max(10).optional(),
});
export type SessionStats = z.infer<typeof sessionStatsSchema>;

export const dedupStatsSchema = z.object({
  merged: nonNegInt(),
  keptTtyNull: nonNegInt(),
  keptProbeTimeout: nonNegInt(),
  keptProbeError: nonNegInt(),
  keptIdentityMismatch: nonNegInt(),
  partialListFailures: nonNegInt(),
  rexRemoteEvictions: nonNegInt(),
});
export type DedupStats = z.infer<typeof dedupStatsSchema>;

export const sessionRefLayerCountsSchema = z.object({
  hook: nonNegInt(),
  pidRef: nonNegInt(),
  liveResume: nonNegInt(),
  argv: nonNegInt(),
  pidId: nonNegInt(),
  fallback: nonNegInt(),
});
export type SessionRefLayerCounts = z.infer<typeof sessionRefLayerCountsSchema>;

export const sessionRefStatsSchema = z.object({
  resolvedByLayer: sessionRefLayerCountsSchema,
  misses: z.record(z.string(), nonNegInt()).optional(),
});
export type SessionRefStats = z.infer<typeof sessionRefStatsSchema>;

export const transcriptStatsSchema = z.object({
  unusableUnsafe: nonNegInt(),
  unusableOversized: nonNegInt(),
  parseErrors: nonNegInt(),
  scanBudgetHits: nonNegInt(),
  deferredAttachFailures: nonNegInt(),
  bindFallbackFlushes: nonNegInt(),
});
export type TranscriptStats = z.infer<typeof transcriptStatsSchema>;

export const statePollerModeSchema = z.enum(["foreground", "background", "stopped"]);
export type StatePollerMode = z.infer<typeof statePollerModeSchema>;

export const unseenTriggerCountsSchema = z.object({
  statusCompleted: nonNegInt(),
  seqCompleted: nonNegInt(),
  assistantCompleted: nonNegInt(),
  markTurnCompleted: nonNegInt(),
});
export type UnseenTriggerCounts = z.infer<typeof unseenTriggerCountsSchema>;

export const unseenStatsSchema = z.object({
  pollerMode: statePollerModeSchema.optional(),
  activeViewerLeases: nonNegInt(),
  activeSubscriptionLeases: nonNegInt(),
  unseenCount: nonNegInt(),
  negativeCacheHits: nonNegInt(),
  negativeCacheSize: nonNegInt(),
  triggers: unseenTriggerCountsSchema.optional(),
});
export type UnseenStats = z.infer<typeof unseenStatsSchema>;

export const approvalScreenRefusalsSchema = z.object({
  total: nonNegInt(),
  byCode: z.record(z.string(), nonNegInt()).optional(),
});
export type ApprovalScreenRefusals = z.infer<typeof approvalScreenRefusalsSchema>;

export const approvalHookDecisionsSchema = z.object({
  allow: nonNegInt(),
  deny: nonNegInt(),
  uncertain: nonNegInt(),
});
export type ApprovalHookDecisions = z.infer<typeof approvalHookDecisionsSchema>;

export const approvalHookFallbacksSchema = z.object({
  total: nonNegInt(),
  byReason: z.record(z.string(), nonNegInt()).optional(),
});
export type ApprovalHookFallbacks = z.infer<typeof approvalHookFallbacksSchema>;

export const approvalHookConfirmationsSchema = z.object({
  confirmed: nonNegInt(),
  unconfirmed: nonNegInt(),
  contradicted: nonNegInt(),
});
export type ApprovalHookConfirmations = z.infer<typeof approvalHookConfirmationsSchema>;

export const approvalStatsSchema = z.object({
  blindCards: nonNegInt(),
  degradedByReason: z.record(z.string(), nonNegInt()).optional(),
  screenRefusals: approvalScreenRefusalsSchema,
  hookRequests: nonNegInt(),
  hookDecisions: approvalHookDecisionsSchema,
  hookFallbacks: approvalHookFallbacksSchema,
  hookConfirmations: approvalHookConfirmationsSchema,
});
export type ApprovalStats = z.infer<typeof approvalStatsSchema>;

export const hookStatusStatsSchema = z.object({
  applied: nonNegInt(),
  fallbacks: nonNegInt(),
  fallbacksByReason: z.record(z.string(), nonNegInt()).optional(),
  validationRejections: z.record(z.string(), nonNegInt()).optional(),
  sustainedDisagreements: z.record(z.string(), nonNegInt()).optional(),
});
export type HookStatusStats = z.infer<typeof hookStatusStatsSchema>;

export const observabilityDiagnosticsSchema = z.object({
  delivery: deliveryStatsSchema.optional(),
  sessions: sessionStatsSchema.optional(),
  dedup: dedupStatsSchema.optional(),
  sessionRef: sessionRefStatsSchema.optional(),
  transcript: transcriptStatsSchema.optional(),
  unseen: unseenStatsSchema.optional(),
  approvals: approvalStatsSchema.optional(),
  hookStatus: hookStatusStatsSchema.optional(),
});
export type ObservabilityDiagnostics = z.infer<typeof observabilityDiagnosticsSchema>;

/** Allowlisted fallback reason keys for opt-in hook-first status resolution (integer counters only). */
export const HOOK_STATUS_FALLBACK_REASONS = [
  "noEvents",
  "expired",
  "sessionMismatch",
  "ancestorsMismatch",
  "processStartMismatch",
  "idOrAgentMismatch",
  "parseOrReadError",
  "timeout",
  "missingSessionId",
  "foregroundUnknown",
  "stalePane",
  "remotePane",
  "fallbackBlockedGuard",
  "staleWorkingFallbackIdle",
  "staleBlockedFallbackIdle",
  "derivedUnknown",
] as const;

export type HookStatusFallbackReason = (typeof HOOK_STATUS_FALLBACK_REASONS)[number];

export const hookStatusFallbackReasonsSchema = z.object({
  noEvents: nonNegInt(),
  expired: nonNegInt(),
  sessionMismatch: nonNegInt(),
  ancestorsMismatch: nonNegInt(),
  processStartMismatch: nonNegInt(),
  idOrAgentMismatch: nonNegInt(),
  parseOrReadError: nonNegInt(),
  timeout: nonNegInt(),
  missingSessionId: nonNegInt(),
  foregroundUnknown: nonNegInt(),
  stalePane: nonNegInt(),
  remotePane: nonNegInt(),
  fallbackBlockedGuard: nonNegInt(),
  staleWorkingFallbackIdle: nonNegInt(),
  staleBlockedFallbackIdle: nonNegInt(),
  derivedUnknown: nonNegInt(),
});
export type HookStatusFallbackReasons = z.infer<typeof hookStatusFallbackReasonsSchema>;

export const hookStatusBackendCountsSchema = z.object({
  hookHit: nonNegInt(),
  fallback: nonNegInt(),
});
export type HookStatusBackendCounts = z.infer<typeof hookStatusBackendCountsSchema>;

/**
 * Privacy-safe aggregate counters for opt-in hook-first status resolution (`preferHookStatus`).
 * Pure integer counts only: never carries commands, prompts, paths, pane IDs, or session IDs.
 */
export const hookStatusResolutionSchema = z.object({
  total: nonNegInt(),
  hookHit: nonNegInt(),
  fallback: nonNegInt(),
  fallbackReasons: hookStatusFallbackReasonsSchema,
  byBackend: z
    .object({
      tmux: hookStatusBackendCountsSchema.optional(),
      herdrCore: hookStatusBackendCountsSchema.optional(),
      rex: hookStatusBackendCountsSchema.optional(),
    })
    .optional(),
});
export type HookStatusResolution = z.infer<typeof hookStatusResolutionSchema>;
