// Agent-neutral pending-request decision broker for synchronous hook approvals.
//
// Invariants:
// - Per-request state machine: waiting -> verifying -> delivering -> resolved | uncertain,
//   plus waiting/verifying -> expired | cancelled | disconnected.
// - Synchronous waiting -> verifying transition before the first await guarantees double-clicks
//   and concurrent resolve() calls deliver at most once with zero duplicate writes.
// - Post-write error invariant: once delivering begins, any transport error transitions to
//   `uncertain` (never `rejected`, never retried).
// - Truncated or non-one-time (`allowScope !== "once"`) requests refuse `allow` with zero
//   decision bytes written and release the hook cleanly (`fallback`).
// - Allow emits ONLY `{ action: "allow", requestId }` (never mutations).
// - Stats expose strictly integer counters (zero payload strings).
import { randomUUID } from "node:crypto";
import type { HookDecisionConnection, HookDecisionReply } from "./hook-decision-server.js";
import { createLogger, extractErrorCode } from "./log.js";
import { observability } from "./observability.js";

const hookLog = createLogger("hook-decision");

function decisionActionLabel(decision: HookBrokerDecision): "allow" | "deny" | "deny_interrupt" {
  return decision.type === "deny" && decision.interrupt === true ? "deny_interrupt" : decision.type;
}

export const HOOK_REQUEST_ID_PREFIX = "hook-approval:";
export const DEFAULT_MAX_HOOK_REQUESTS_PER_PANE = 8;
export const DEFAULT_MAX_HOOK_REQUESTS_GLOBAL = 64;
export const DEFAULT_HOOK_WAIT_MS = 30_000;
export const DEFAULT_TERMINAL_RETENTION = 128;

export type HookRequestState =
  | "waiting"
  | "verifying"
  | "delivering"
  | "resolved"
  | "expired"
  | "cancelled"
  | "disconnected"
  | "uncertain";

export type HookAllowScope = "once" | "trust" | "none";

export interface HookBrokerAdmitInput<TMeta = unknown> {
  readonly connection: HookDecisionConnection;
  readonly paneId: string;
  readonly sessionId: string;
  readonly agentId?: string;
  readonly agentType?: string;
  readonly toolName: string;
  readonly ts: number;
  readonly ancestors?: readonly number[];
  readonly truncated?: boolean;
  readonly allowScope?: HookAllowScope;
  readonly waitMs?: number;
  readonly meta?: TMeta;
}

export type HookBrokerAdmitResult<TMeta = unknown> =
  | { readonly admitted: true; readonly entry: HookPendingEntry<TMeta> }
  | { readonly admitted: false; readonly reason: "capacity_exceeded" | "connection_closed" | "broker_stopped" };

export interface HookPendingEntry<TMeta = unknown> {
  readonly requestId: string;
  readonly paneId: string;
  readonly sessionId: string;
  readonly agentId: string;
  readonly agentType?: string;
  readonly toolName: string;
  readonly ts: number;
  readonly admittedAt: number;
  readonly expiresAt: number;
  readonly ancestors: readonly number[];
  readonly truncated: boolean;
  readonly allowScope: HookAllowScope;
  readonly state: HookRequestState;
  readonly terminalReason?: string;
  readonly meta?: TMeta;
}

export type HookBrokerDecision =
  | { readonly type: "allow" }
  | { readonly type: "deny"; readonly message?: string; readonly interrupt?: boolean };

export type HookBrokerVerifyResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly cancelAction?: "fallback" | "cancelled";
      readonly cancelReason?: string;
    };

export interface HookBrokerResolveOptions<TMeta = unknown> {
  /** Async pre-write verification run while in `verifying` state (zero bytes written if it fails). */
  readonly verify?: (entry: HookPendingEntry<TMeta>) => Promise<HookBrokerVerifyResult> | HookBrokerVerifyResult;
}

export type HookBrokerResolveResult =
  | { readonly type: "resolved"; readonly requestId: string; readonly action: "allow" | "deny"; readonly deliveredAt: number }
  | { readonly type: "rejected"; readonly code: string; readonly message: string }
  | { readonly type: "uncertain"; readonly message: string };

export interface HookRequestFilter {
  readonly paneId?: string;
  readonly sessionId?: string;
  readonly agentId?: string;
  readonly toolName?: string;
  readonly maxTs?: number;
  readonly minTs?: number;
}

export interface HookCancelMatchingOptions {
  /** When true, cancel only the oldest matching active request (FIFO). */
  readonly fifo?: boolean;
  readonly action?: "cancelled" | "fallback";
}

export interface HookBrokerChangeEvent<TMeta = unknown> {
  readonly type: "admitted" | "resolved" | "expired" | "cancelled" | "disconnected" | "uncertain";
  readonly requestId: string;
  readonly paneId: string;
  readonly sessionId: string;
  readonly agentId: string;
  readonly reason?: string;
  readonly entry: HookPendingEntry<TMeta>;
}

/** Integer-only counters safe for diagnostics (never contains payloads or identifiers). */
export interface HookBrokerStats {
  readonly active: number;
  readonly admitted: number;
  readonly allowed: number;
  readonly denied: number;
  readonly fallbacks: number;
  readonly cancelled: number;
  readonly expired: number;
  readonly disconnected: number;
  readonly uncertain: number;
  readonly capacityRejected: number;
}

export interface HookDecisionBrokerOptions {
  readonly maxPerPane?: number;
  readonly maxGlobal?: number;
  readonly defaultWaitMs?: number;
  readonly maxTerminalRetention?: number;
  readonly now?: () => number;
  readonly idFactory?: () => string;
}

interface InternalEntry<TMeta> {
  readonly requestId: string;
  readonly connection: HookDecisionConnection;
  readonly paneId: string;
  readonly sessionId: string;
  readonly agentId: string;
  readonly agentType?: string;
  readonly toolName: string;
  readonly ts: number;
  readonly admittedAt: number;
  readonly expiresAt: number;
  readonly ancestors: readonly number[];
  readonly truncated: boolean;
  readonly allowScope: HookAllowScope;
  readonly meta?: TMeta;
  state: HookRequestState;
  terminalReason?: string;
  timer: ReturnType<typeof setTimeout> | null;
  unsubscribeClose: (() => void) | null;
}

function snapshotOf<TMeta>(entry: InternalEntry<TMeta>): HookPendingEntry<TMeta> {
  return {
    requestId: entry.requestId,
    paneId: entry.paneId,
    sessionId: entry.sessionId,
    agentId: entry.agentId,
    ...(entry.agentType !== undefined ? { agentType: entry.agentType } : {}),
    toolName: entry.toolName,
    ts: entry.ts,
    admittedAt: entry.admittedAt,
    expiresAt: entry.expiresAt,
    ancestors: entry.ancestors,
    truncated: entry.truncated,
    allowScope: entry.allowScope,
    state: entry.state,
    ...(entry.terminalReason !== undefined ? { terminalReason: entry.terminalReason } : {}),
    ...(entry.meta !== undefined ? { meta: entry.meta } : {}),
  };
}

function matchesFilter<TMeta>(entry: InternalEntry<TMeta>, filter?: HookRequestFilter): boolean {
  if (!filter) return true;
  if (filter.paneId !== undefined && entry.paneId !== filter.paneId) return false;
  if (filter.sessionId !== undefined && entry.sessionId !== filter.sessionId) return false;
  if (filter.agentId !== undefined && entry.agentId !== filter.agentId) return false;
  if (filter.toolName !== undefined && entry.toolName !== filter.toolName) return false;
  if (filter.maxTs !== undefined && entry.ts > filter.maxTs) return false;
  if (filter.minTs !== undefined && entry.ts < filter.minTs) return false;
  return true;
}

export class HookDecisionBroker<TMeta = unknown> {
  private readonly active = new Map<string, InternalEntry<TMeta>>();
  private readonly terminal = new Map<string, HookPendingEntry<TMeta>>();
  private readonly listeners = new Set<(event: HookBrokerChangeEvent<TMeta>) => void>();

  private readonly maxPerPane: number;
  private readonly maxGlobal: number;
  private readonly defaultWaitMs: number;
  private readonly maxTerminalRetention: number;
  private readonly now: () => number;
  private readonly idFactory: () => string;

  private stopped = false;
  private counters = {
    admitted: 0,
    allowed: 0,
    denied: 0,
    fallbacks: 0,
    cancelled: 0,
    expired: 0,
    disconnected: 0,
    uncertain: 0,
    capacityRejected: 0,
  };

  constructor(options: HookDecisionBrokerOptions = {}) {
    this.maxPerPane = Math.max(1, options.maxPerPane ?? DEFAULT_MAX_HOOK_REQUESTS_PER_PANE);
    this.maxGlobal = Math.max(1, options.maxGlobal ?? DEFAULT_MAX_HOOK_REQUESTS_GLOBAL);
    this.defaultWaitMs = Math.max(1, options.defaultWaitMs ?? DEFAULT_HOOK_WAIT_MS);
    this.maxTerminalRetention = Math.max(1, options.maxTerminalRetention ?? DEFAULT_TERMINAL_RETENTION);
    this.now = options.now ?? Date.now;
    this.idFactory = options.idFactory ?? (() => `${HOOK_REQUEST_ID_PREFIX}${randomUUID()}`);
  }

  admit(input: HookBrokerAdmitInput<TMeta>): HookBrokerAdmitResult<TMeta> {
    if (this.stopped) {
      this.counters.fallbacks += 1;
      hookLog.info("admit_rejected", { paneId: input.paneId, reason: "broker_stopped" });
      observability.recordApprovalHookFallback("broker_stopped");
      void input.connection.send({ action: "fallback", reason: "server_stopping" }).catch(() => {});
      return { admitted: false, reason: "broker_stopped" };
    }
    if (!input.connection.isOpen || input.connection.hasReplied) {
      hookLog.warn("admit_rejected", { paneId: input.paneId, reason: "connection_closed" });
      observability.recordApprovalHookFallback("connection_closed");
      return { admitted: false, reason: "connection_closed" };
    }

    if (this.active.size >= this.maxGlobal || this.activeCountForPane(input.paneId) >= this.maxPerPane) {
      this.counters.capacityRejected += 1;
      this.counters.fallbacks += 1;
      hookLog.warn(
        "admit_rejected",
        { paneId: input.paneId, reason: "capacity_exceeded", active: this.active.size },
        { key: `admit_cap:${input.paneId}`, windowMs: 60_000, maxInWindow: 5 },
      );
      observability.recordApprovalHookFallback("capacity_exceeded");
      void input.connection.send({ action: "fallback", reason: "capacity_exceeded" }).catch(() => {});
      return { admitted: false, reason: "capacity_exceeded" };
    }

    const requestId = this.idFactory();
    const admittedAt = this.now();
    const waitMs = Math.max(1, input.waitMs ?? this.defaultWaitMs);
    const truncated = Boolean(input.truncated);
    const allowScope: HookAllowScope = input.allowScope ?? (truncated ? "none" : "once");

    const entry: InternalEntry<TMeta> = {
      requestId,
      connection: input.connection,
      paneId: input.paneId,
      sessionId: input.sessionId,
      agentId: input.agentId ?? "",
      ...(input.agentType !== undefined ? { agentType: input.agentType } : {}),
      toolName: input.toolName,
      ts: input.ts,
      admittedAt,
      expiresAt: admittedAt + waitMs,
      ancestors: input.ancestors ? [...input.ancestors] : [],
      truncated,
      allowScope,
      ...(input.meta !== undefined ? { meta: input.meta } : {}),
      state: "waiting",
      timer: null,
      unsubscribeClose: null,
    };

    entry.timer = setTimeout(() => {
      this.handleTimeout(entry);
    }, waitMs);
    entry.timer.unref?.();

    entry.unsubscribeClose = input.connection.onClose(() => {
      this.handleDisconnect(entry);
    });

    this.active.set(requestId, entry);
    this.counters.admitted += 1;
    hookLog.info("wait_started", {
      requestId,
      paneId: entry.paneId,
      waitMs,
      allowScope: entry.allowScope,
      truncated: entry.truncated,
      isSubagent: entry.agentId.length > 0,
    });
    const snap = snapshotOf(entry);
    this.emit({
      type: "admitted",
      requestId,
      paneId: entry.paneId,
      sessionId: entry.sessionId,
      agentId: entry.agentId,
      entry: snap,
    });
    return { admitted: true, entry: snap };
  }

  async resolve(
    requestId: string,
    decision: HookBrokerDecision,
    options: HookBrokerResolveOptions<TMeta> = {},
  ): Promise<HookBrokerResolveResult> {
    // Synchronous lookup & waiting -> verifying transition BEFORE the first await.
    const actionLabel = decisionActionLabel(decision);
    const entry = this.active.get(requestId);
    if (!entry) {
      const prior = this.terminal.get(requestId);
      if (prior && (prior.state === "resolved" || prior.state === "uncertain")) {
        hookLog.warn("decision_rejected", { requestId, action: actionLabel, code: "already_resolved" });
        return {
          type: "rejected",
          code: "already_resolved",
          message: "Approval request was already resolved.",
        };
      }
      hookLog.warn("decision_rejected", {
        requestId,
        action: actionLabel,
        code: "not_pending",
        ...(prior ? { reason: prior.state } : {}),
      });
      return {
        type: "rejected",
        code: "not_pending",
        message: prior ? `Approval request is no longer pending (${prior.state}).` : "Approval request is not pending.",
      };
    }

    if (entry.state !== "waiting") {
      hookLog.warn("decision_rejected", {
        requestId,
        paneId: entry.paneId,
        action: actionLabel,
        code: "already_resolved",
        reason: entry.state,
      });
      return {
        type: "rejected",
        code: "already_resolved",
        message: "Approval request is already being resolved.",
      };
    }

    // Claim the entry synchronously so any concurrent duplicate call is rejected immediately.
    entry.state = "verifying";

    if (decision.type === "allow" && (entry.truncated || entry.allowScope !== "once")) {
      const snap = this.finalizeActive(entry, "cancelled", "truncated_dialog");
      this.counters.fallbacks += 1;
      hookLog.warn("decision_rejected", {
        requestId: entry.requestId,
        paneId: entry.paneId,
        action: actionLabel,
        code: "truncated_dialog",
        reason: "truncated_dialog",
      });
      observability.recordApprovalHookFallback("truncated_dialog");
      await this.sendBestEffort(entry.connection, { action: "fallback", reason: "truncated_dialog" });
      this.emit({
        type: "cancelled",
        requestId: entry.requestId,
        paneId: entry.paneId,
        sessionId: entry.sessionId,
        agentId: entry.agentId,
        reason: "truncated_dialog",
        entry: snap,
      });
      return {
        type: "rejected",
        code: "truncated_dialog",
        message: "Cannot allow a truncated or non-one-time approval via hook; decide in the terminal.",
      };
    }

    if (!entry.connection.isOpen || entry.connection.hasReplied) {
      const snap = this.finalizeActive(entry, "disconnected", "client_disconnected");
      this.counters.disconnected += 1;
      hookLog.warn("decision_rejected", {
        requestId: entry.requestId,
        paneId: entry.paneId,
        action: actionLabel,
        code: "not_pending",
        reason: "client_disconnected",
      });
      observability.recordApprovalHookFallback("client_disconnected");
      this.emit({
        type: "disconnected",
        requestId: entry.requestId,
        paneId: entry.paneId,
        sessionId: entry.sessionId,
        agentId: entry.agentId,
        reason: "client_disconnected",
        entry: snap,
      });
      return {
        type: "rejected",
        code: "not_pending",
        message: "Approval hook connection closed before decision could be delivered.",
      };
    }

    if (options.verify) {
      let verifyResult: HookBrokerVerifyResult;
      try {
        verifyResult = await options.verify(snapshotOf(entry));
      } catch (error) {
        if (entry.state === "verifying") {
          const snap = this.finalizeActive(entry, "cancelled", "verification_error");
          this.counters.fallbacks += 1;
          hookLog.warn("decision_rejected", {
            requestId: entry.requestId,
            paneId: entry.paneId,
            action: actionLabel,
            code: "verification_failed",
            reason: "verification_error",
            errorCode: extractErrorCode(error),
          });
          observability.recordApprovalHookFallback("verification_error");
          await this.sendBestEffort(entry.connection, { action: "fallback", reason: "verification_error" });
          this.emit({
            type: "cancelled",
            requestId: entry.requestId,
            paneId: entry.paneId,
            sessionId: entry.sessionId,
            agentId: entry.agentId,
            reason: "verification_error",
            entry: snap,
          });
        }
        return {
          type: "rejected",
          code: "verification_failed",
          message: "Pre-write verification failed; no decision was sent.",
        };
      }

      // Guard against disconnect, external cancel, or timeout that occurred while verify() was awaiting.
      if (entry.state !== "verifying") {
        hookLog.warn("decision_rejected", {
          requestId: entry.requestId,
          paneId: entry.paneId,
          action: actionLabel,
          code: "not_pending",
          reason: entry.state,
        });
        return {
          type: "rejected",
          code: "not_pending",
          message: `Approval request became ${entry.state} during verification; no decision was sent.`,
        };
      }

      if (!verifyResult.ok) {
        const cancelAction = verifyResult.cancelAction ?? "fallback";
        const cancelReason = verifyResult.cancelReason ?? verifyResult.code;
        const snap = this.finalizeActive(entry, "cancelled", cancelReason);
        if (cancelAction === "fallback") {
          this.counters.fallbacks += 1;
          observability.recordApprovalHookFallback(cancelReason);
        } else {
          this.counters.cancelled += 1;
        }
        hookLog.warn("decision_rejected", {
          requestId: entry.requestId,
          paneId: entry.paneId,
          action: actionLabel,
          code: verifyResult.code,
          reason: cancelReason,
        });
        await this.sendBestEffort(entry.connection, { action: cancelAction, reason: cancelReason });
        this.emit({
          type: "cancelled",
          requestId: entry.requestId,
          paneId: entry.paneId,
          sessionId: entry.sessionId,
          agentId: entry.agentId,
          reason: cancelReason,
          entry: snap,
        });
        return {
          type: "rejected",
          code: verifyResult.code,
          message: verifyResult.message,
        };
      }
    }

    if (!entry.connection.isOpen || entry.connection.hasReplied) {
      const snap = this.finalizeActive(entry, "disconnected", "client_disconnected");
      this.counters.disconnected += 1;
      hookLog.warn("decision_rejected", {
        requestId: entry.requestId,
        paneId: entry.paneId,
        action: actionLabel,
        code: "not_pending",
        reason: "client_disconnected",
      });
      observability.recordApprovalHookFallback("client_disconnected");
      this.emit({
        type: "disconnected",
        requestId: entry.requestId,
        paneId: entry.paneId,
        sessionId: entry.sessionId,
        agentId: entry.agentId,
        reason: "client_disconnected",
        entry: snap,
      });
      return {
        type: "rejected",
        code: "not_pending",
        message: "Approval hook connection closed before decision could be delivered.",
      };
    }

    // Clear wait timer synchronously and enter delivering right before writing decision bytes.
    this.clearEntryHooks(entry);
    entry.state = "delivering";

    const reply: HookDecisionReply =
      decision.type === "allow"
        ? { action: "allow", requestId: entry.requestId }
        : {
            action: "deny",
            requestId: entry.requestId,
            ...(decision.message !== undefined ? { message: decision.message } : {}),
            ...(decision.interrupt === true ? { interrupt: true } : {}),
          };

    try {
      await entry.connection.send(reply);
    } catch (error) {
      const snap = this.finalizeActive(entry, "uncertain", "delivery_error");
      this.counters.uncertain += 1;
      hookLog.warn("decision_uncertain", {
        requestId: entry.requestId,
        paneId: entry.paneId,
        action: actionLabel,
        errorCode: extractErrorCode(error),
        durationMs: Math.max(0, this.now() - entry.admittedAt),
      });
      observability.recordApprovalHookDecision("uncertain");
      this.emit({
        type: "uncertain",
        requestId: entry.requestId,
        paneId: entry.paneId,
        sessionId: entry.sessionId,
        agentId: entry.agentId,
        reason: "delivery_error",
        entry: snap,
      });
      return {
        type: "uncertain",
        message: "Approval decision write failed after delivery started; check the terminal.",
      };
    }

    const deliveredAt = this.now();
    const snap = this.finalizeActive(entry, "resolved", decision.type);
    if (decision.type === "allow") this.counters.allowed += 1;
    else this.counters.denied += 1;
    hookLog.info("decision_delivered", {
      requestId: entry.requestId,
      paneId: entry.paneId,
      action: actionLabel,
      durationMs: Math.max(0, deliveredAt - entry.admittedAt),
      isSubagent: entry.agentId.length > 0,
    });
    observability.recordApprovalHookDecision(decision.type);
    this.emit({
      type: "resolved",
      requestId: entry.requestId,
      paneId: entry.paneId,
      sessionId: entry.sessionId,
      agentId: entry.agentId,
      reason: decision.type,
      entry: snap,
    });
    return {
      type: "resolved",
      requestId: entry.requestId,
      action: decision.type,
      deliveredAt,
    };
  }

  cancel(requestId: string, reason = "cancelled", action: "cancelled" | "fallback" = "cancelled"): boolean {
    const entry = this.active.get(requestId);
    if (!entry || (entry.state !== "waiting" && entry.state !== "verifying")) {
      return false;
    }
    const snap = this.finalizeActive(entry, "cancelled", reason);
    if (action === "fallback") {
      this.counters.fallbacks += 1;
      observability.recordApprovalHookFallback(reason);
    } else {
      this.counters.cancelled += 1;
    }
    hookLog.info("request_cancelled", {
      requestId: entry.requestId,
      paneId: entry.paneId,
      action,
      reason,
      durationMs: Math.max(0, this.now() - entry.admittedAt),
    });
    void this.sendBestEffort(entry.connection, { action, reason });
    this.emit({
      type: "cancelled",
      requestId: entry.requestId,
      paneId: entry.paneId,
      sessionId: entry.sessionId,
      agentId: entry.agentId,
      reason,
      entry: snap,
    });
    return true;
  }

  cancelMatching(
    filter: HookRequestFilter,
    reason: string,
    options: HookCancelMatchingOptions = {},
  ): string[] {
    const action = options.action ?? "cancelled";
    const candidates: InternalEntry<TMeta>[] = [];
    for (const entry of this.active.values()) {
      if (entry.state !== "waiting" && entry.state !== "verifying") continue;
      if (matchesFilter(entry, filter)) {
        candidates.push(entry);
      }
    }
    if (candidates.length === 0) return [];
    const targets = options.fifo ? [candidates[0]!] : candidates;
    const cancelledIds: string[] = [];
    for (const target of targets) {
      if (this.cancel(target.requestId, reason, action)) {
        cancelledIds.push(target.requestId);
      }
    }
    return cancelledIds;
  }

  cancelAllForPane(
    paneId: string,
    reason = "pane_cancelled",
    action: "cancelled" | "fallback" = "cancelled",
  ): string[] {
    return this.cancelMatching({ paneId }, reason, { action });
  }

  listPending(filter?: HookRequestFilter): HookPendingEntry<TMeta>[] {
    const out: HookPendingEntry<TMeta>[] = [];
    for (const entry of this.active.values()) {
      if (matchesFilter(entry, filter)) {
        out.push(snapshotOf(entry));
      }
    }
    return out;
  }

  /**
   * Return the latest active (`"waiting"` or `"verifying"`) synchronous permission wait for `(paneId, sessionId)`,
   * or `null` when stopped, expired, disconnected, delivering, or absent.
   */
  getActivePermission(paneId: string, sessionId: string): { ts: number; ancestors?: readonly number[] } | null {
    if (this.stopped || !paneId || !sessionId) return null;
    const nowMs = this.now();
    let bestTs: number | null = null;
    let bestAncestors: readonly number[] | undefined;
    for (const entry of this.active.values()) {
      if (entry.paneId !== paneId || entry.sessionId !== sessionId) continue;
      if (entry.state !== "waiting" && entry.state !== "verifying") continue;
      if (!entry.connection.isOpen || entry.connection.hasReplied) continue;
      if (nowMs >= entry.expiresAt) continue;
      const ts = Number.isSafeInteger(entry.ts) && entry.ts > 0 ? entry.ts : entry.admittedAt;
      if (bestTs === null || ts >= bestTs) {
        bestTs = ts;
        bestAncestors = entry.ancestors.length > 0 ? entry.ancestors : undefined;
      }
    }
    if (bestTs === null) return null;
    return bestAncestors ? { ts: bestTs, ancestors: bestAncestors } : { ts: bestTs };
  }

  get(requestId: string): HookPendingEntry<TMeta> | undefined {
    const active = this.active.get(requestId);
    if (active) return snapshotOf(active);
    return this.terminal.get(requestId);
  }

  onChange(listener: (event: HookBrokerChangeEvent<TMeta>) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  stats(): HookBrokerStats {
    return {
      active: this.active.size,
      admitted: this.counters.admitted,
      allowed: this.counters.allowed,
      denied: this.counters.denied,
      fallbacks: this.counters.fallbacks,
      cancelled: this.counters.cancelled,
      expired: this.counters.expired,
      disconnected: this.counters.disconnected,
      uncertain: this.counters.uncertain,
      capacityRejected: this.counters.capacityRejected,
    };
  }

  async stop(reason = "server_stopping"): Promise<void> {
    this.stopped = true;
    const pendingSends: Promise<void>[] = [];
    for (const entry of [...this.active.values()]) {
      if (entry.state !== "waiting" && entry.state !== "verifying") {
        this.clearEntryHooks(entry);
        continue;
      }
      const snap = this.finalizeActive(entry, "cancelled", reason);
      this.counters.fallbacks += 1;
      observability.recordApprovalHookFallback(reason);
      pendingSends.push(this.sendBestEffort(entry.connection, { action: "fallback", reason }));
      this.emit({
        type: "cancelled",
        requestId: entry.requestId,
        paneId: entry.paneId,
        sessionId: entry.sessionId,
        agentId: entry.agentId,
        reason,
        entry: snap,
      });
    }
    if (pendingSends.length > 0) {
      hookLog.info("broker_stopped", { count: pendingSends.length, reason });
      await Promise.allSettled(pendingSends);
    }
  }

  private activeCountForPane(paneId: string): number {
    let count = 0;
    for (const entry of this.active.values()) {
      if (entry.paneId === paneId) count += 1;
    }
    return count;
  }

  private handleTimeout(entry: InternalEntry<TMeta>): void {
    if (entry.state !== "waiting" && entry.state !== "verifying") return;
    const snap = this.finalizeActive(entry, "expired", "timeout");
    this.counters.expired += 1;
    this.counters.fallbacks += 1;
    hookLog.info("wait_timeout", {
      requestId: entry.requestId,
      paneId: entry.paneId,
      durationMs: Math.max(0, this.now() - entry.admittedAt),
      isSubagent: entry.agentId.length > 0,
    });
    observability.recordApprovalHookFallback("timeout");
    void this.sendBestEffort(entry.connection, { action: "fallback", reason: "timeout" });
    this.emit({
      type: "expired",
      requestId: entry.requestId,
      paneId: entry.paneId,
      sessionId: entry.sessionId,
      agentId: entry.agentId,
      reason: "timeout",
      entry: snap,
    });
  }

  private handleDisconnect(entry: InternalEntry<TMeta>): void {
    if (entry.state !== "waiting" && entry.state !== "verifying") return;
    const snap = this.finalizeActive(entry, "disconnected", "client_disconnected");
    this.counters.disconnected += 1;
    hookLog.info("client_disconnected", {
      requestId: entry.requestId,
      paneId: entry.paneId,
      durationMs: Math.max(0, this.now() - entry.admittedAt),
    });
    observability.recordApprovalHookFallback("client_disconnected");
    this.emit({
      type: "disconnected",
      requestId: entry.requestId,
      paneId: entry.paneId,
      sessionId: entry.sessionId,
      agentId: entry.agentId,
      reason: "client_disconnected",
      entry: snap,
    });
  }

  private clearEntryHooks(entry: InternalEntry<TMeta>): void {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.unsubscribeClose) {
      entry.unsubscribeClose();
      entry.unsubscribeClose = null;
    }
  }

  private finalizeActive(
    entry: InternalEntry<TMeta>,
    nextState: Exclude<HookRequestState, "waiting" | "verifying" | "delivering">,
    terminalReason: string,
  ): HookPendingEntry<TMeta> {
    this.clearEntryHooks(entry);
    entry.state = nextState;
    entry.terminalReason = terminalReason;
    this.active.delete(entry.requestId);
    const snap = snapshotOf(entry);
    this.terminal.delete(entry.requestId);
    this.terminal.set(entry.requestId, snap);
    while (this.terminal.size > this.maxTerminalRetention) {
      const oldest = this.terminal.keys().next().value;
      if (oldest === undefined) break;
      this.terminal.delete(oldest);
    }
    return snap;
  }

  private async sendBestEffort(connection: HookDecisionConnection, reply: HookDecisionReply): Promise<void> {
    if (!connection.isOpen || connection.hasReplied) return;
    try {
      await connection.send(reply);
    } catch {
      connection.destroy();
    }
  }

  private emit(event: HookBrokerChangeEvent<TMeta>): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Isolate listener failures from broker state transitions.
      }
    }
  }
}
