import type {
  ProviderPermissionRequest,
  ProviderPermissionResponse,
  ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import type {
  ApprovalContext, ApprovalOptionTarget, ApprovalTransport, ConfigTarget, DecisionOutcome, DecisionRecord,
  HarnessAdapter, HookInterruptResult, PendingDecision, ResolveResult,
} from "./harness/types.js";
import type { MuxHarnessSession } from "./session.js";
import { sleep as defaultSleep } from "./backend/async.js";
import { MAX_DECISIONS } from "./binding.js";
import {
  DECISION_PLUGIN_ID,
  DECISION_ROW_KIND,
  DECISION_ROW_VERSION,
  type DecisionRowData,
} from "../shared/decision.js";
import {
  buildDecisionRow,
  buildPermissionRequest,
  buildPermissionResponse,
  effectiveApprovalAllowScope,
  parsePermissionDecision,
} from "./approvals-cards.js";
import { readOnlyQuestionNotice } from "./approvals-questions.js";
import { createLogger, extractErrorCode } from "./log.js";
import { observability } from "./observability.js";
import { replayedPendingSince, stalePendingIds } from "./approvals-pending.js";

const approvalsLog = createLogger("approvals");

/** Approvals need both halves of the adapter contract. */
export function supportsApprovals(adapter: HarnessAdapter): boolean {
  return typeof adapter.snapshotApprovals === "function" && typeof adapter.resolveApproval === "function";
}

const BURST_DELAYS_MS = [250, 500];
const STEADY_DELAY_MS = 1000;
/** After an uncertain write the harness is polled this many times before the card is shown again. */
const UNCERTAIN_POLLS = 2;
const PRE_WRITE_REFUSALS = new Set(["unavailable", "bad_request", "invalid_decision", "unsafe_selection", "truncated_dialog"]);
const IDENTITY_REFUSALS = new Set(["unknown_request", "ref_mismatch", "identity_mismatch", "no_session"]);
const NO_LONGER_PENDING_REFUSALS = new Set(["already_resolved", "not_pending"]);
const SUPERSEDED_WITHDRAW_NOTE = "Replaced by a card with full dialog details";

/** Maximum number of settled (`resolved` / `withdrawn`) cards retained in memory for dedup and late-ack handling. */
export const MAX_SETTLED_CARDS = MAX_DECISIONS;

type CardState = "open" | "resolving" | "resolved" | "withdrawn";
interface Card {
  id: string;
  native: PendingDecision;
  request: ProviderPermissionRequest;
  /** Question cards: the unique Paseo header of each question, same order as `native.questions`. */
  headers: string[];
  /** Tool cards: immutable 1:1 map from secondary option action IDs to their bound TUI option targets. */
  actionMap: ReadonlyMap<string, ApprovalOptionTarget>;
  state: CardState;
  /** Paseo currently shows the card (it deletes the card the moment the user clicks). */
  visible: boolean;
  /** Polls to wait before an uncertain card is shown again. */
  hold: number;
  resolvedEmitted: boolean;
  /** True while `answerPaseo` is in flight so eviction never drops the card before Paseo forwards `respond`. */
  answering?: boolean;
  /** An outcome observed while our own decision was in flight. */
  outcomeSeen?: DecisionRecord;
}

export type ApprovalsEnabled = "unknown" | "on" | "off";

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** Turns a harness's pending approvals and questions into Paseo permission cards, and decisions back into the harness. Owned by one session. */
export class ApprovalController {
  enabled: ApprovalsEnabled;
  private cursor: number | null = null;
  private readonly cards = new Map<string, Card>();
  private agentId: string | null = null;
  private wasBlocked = false;
  private looping = false;
  private closed = false;
  private queue: Promise<void> = Promise.resolve();
  private readonly notices = new Set<string>();
  /** Decision row id -> when this controller started waiting for its confirmation (ms, session clock). */
  private readonly pendingConfirmations = new Map<string, number>();
  private confirmingNoticeActive = false;

  private static readonly CONFIRMING_NOTICE_ID = "approval-confirming";
  private static readonly CONFIRMING_NOTICE_TITLE = "Confirming your decision";
  private static readonly CONFIRMING_NOTICE_DESCRIPTION =
    "Checking whether your decision reached the agent. If it did not go through, the card will reappear shortly.";

  constructor(private readonly session: MuxHarnessSession) {
    this.enabled = supportsApprovals(session.adapter) ? "unknown" : "off";
  }

  /** Number of cards currently tracked in memory (active + retained settled window). */
  get cardCount(): number { return this.cards.size; }

  /** Read-only view of the most recent active, visible, non-held, non-superseded pending decision for overview summaries. */
  currentPendingDecision(): PendingDecision | null {
    if (this.closed || !this.active()) return null;
    let latest: PendingDecision | null = null;
    for (const card of this.cards.values()) {
      if (card.state === "open" && card.visible && card.hold === 0 && !this.isSuperseded(card.id)) {
        latest = card.native;
      }
    }
    return latest;
  }

  private notifyChange(): void {
    try {
      this.session.deps.onApprovalChange?.();
    } catch {
      // Best-effort overview dirty signal; never interfere with approval state transitions.
    }
  }

  private get adapter(): HarnessAdapter { return this.session.adapter; }
  private get decisions() { return this.session.state.binding.decisions ??= []; }

  private target(): ConfigTarget | null {
    const { occupant, sessionRef, terminalId } = this.session.state.binding;
    if (!occupant) return null;
    if (sessionRef) return { pid: occupant.pid, ref: sessionRef, instanceId: occupant.instanceId };
    // Lazy-ref adapters (Claude/Codex/Antigravity) can be blocked on a startup trust dialog before
    // any native session ID exists; supply a stable placeholder ref so TUI approval cards work immediately.
    if (this.session.lazySessionRef) {
      return { pid: occupant.pid, ref: { kind: "id", value: `pending:${terminalId}` }, instanceId: occupant.instanceId };
    }
    return null;
  }
  private approvalContext(): ApprovalContext {
    const paneId = this.session.observation.paneId() ?? (this.session.state.binding.terminalId || undefined);
    const capabilities = this.session.deps.capabilities?.(paneId);
    return {
      pane: this.session.observation,
      status: this.session.state.status,
      ...(this.session.state.binding.cwd ? { cwd: this.session.state.binding.cwd } : {}),
      ...(this.session.deps.host ? { host: this.session.deps.host } : {}),
      ...(capabilities ? { capabilities } : {}),
      ...(this.session.deps.readProcessInstanceId ? { readProcessInstanceId: this.session.deps.readProcessInstanceId } : {}),
    };
  }
  private canAttachTerminal(): boolean {
    const paneId = this.session.observation.paneId() ?? (this.session.state.binding.terminalId || undefined);
    return this.session.deps.capabilities?.(paneId)?.terminalAttach === true;
  }

  private get sessionId(): string { return this.session.sessionId; }

  /** Session open: remember Paseo's id for this agent (Paseo injects it into the provider env). */
  begin(config: ProviderSessionConfig): void { this.agentId = config.env?.PASEO_AGENT_ID || null; }

  /** Re-send persisted decision rows so they survive a plugin reload. */
  replay(): void {
    const now = this.clockNow();
    for (const stored of this.decisions) {
      this.emitRow(stored.id, stored.data);
      // Still waiting for evidence when the session went away: the adapter may still track it, so keep listening.
      if (stored.data.confirmation === "pending") this.pendingConfirmations.set(stored.id, replayedPendingSince(stored.data.at, now));
    }
    // A read-only chat observes nothing, so nothing can settle a row there but this.
    this.settleStalePending(!this.active());
    if (this.pendingConfirmations.size > 0) this.startLoop({ skipImmediate: true });
  }

  private clockNow(): number { return (this.session.deps.now ?? Date.now)(); }

  /** A row still waiting past the bound (or at all, with `force`) gets no evidence any more: `unconfirmed`, never success. */
  private settleStalePending(force = false): void {
    for (const id of stalePendingIds(this.pendingConfirmations, this.clockNow(), force)) {
      this.pendingConfirmations.delete(id);
      const stored = this.decisions.find((entry) => entry.id === id);
      if (stored?.data.confirmation !== "pending") continue;
      stored.data = { ...stored.data, confirmation: "unconfirmed" };
      this.emitRow(id, stored.data);
      this.session.persist();
    }
  }

  /** First read after open validation; decides whether this chat has approvals at all. */
  async initialPoll(): Promise<void> {
    if (this.enabled === "off") return;
    await this.pollSerial();
  }

  /** Every backend status observation (also repeated ones). */
  observeStatus(status: string): void {
    if (this.enabled === "off" || this.closed) return;
    const blocked = status === "blocked";
    if (blocked && !this.wasBlocked) { this.wasBlocked = true; this.startLoop(); }
    else if (!blocked && this.wasBlocked) { this.wasBlocked = false; void this.pollSerial(); }
  }

  connectivityRestored(): void {
    if (this.enabled !== "off" && !this.closed) void this.pollSerial();
  }

  /** Trigger an immediate approval poll (e.g. when a synchronous hook request arrives or changes state). */
  wake(): void {
    if (this.enabled !== "off" && this.active() && this.session.state.connected) {
      void this.pollSerial();
    }
  }

  /** Attempt to stop pending hook-backed approval(s) via `deny` + `interrupt: true` before Stop falls back to keys. */
  async interruptPendingHook(): Promise<HookInterruptResult> {
    if (this.closed || !this.active()) return { type: "none" };
    const interrupt = this.adapter.interruptPendingHookApprovals;
    const target = this.target();
    if (!interrupt || !target) return { type: "none" };
    const generation = this.session.state.generation;
    let result: HookInterruptResult;
    try {
      result = await interrupt.call(this.adapter, target, this.session.signal, this.approvalContext());
    } catch (error) {
      approvalsLog.warn("hook_interrupt_error", {
        paneId: this.session.observation.paneId() ?? this.session.state.binding.terminalId,
        adapter: this.adapter.id,
        channel: "hook",
        errorCode: extractErrorCode(error),
        outcome: "uncertain",
      });
      return { type: "uncertain", message: messageOf(error) };
    }
    if (this.closed || !this.session.current(generation)) return result;
    if (result.type === "interrupted") {
      for (const outcome of result.outcomes) {
        const card = this.cards.get(outcome.id);
        if (!card || card.state === "resolved" || card.state === "withdrawn") continue;
        if (card.state === "resolving") {
          card.outcomeSeen = outcome;
          continue;
        }
        const wasVisible = card.visible;
        if (wasVisible) card.answering = true;
        this.settleCard(card, "resolved");
        this.syncConfirmingNotice();
        this.record(card, buildDecisionRow(card, this.adapter.label, outcome.outcome, outcome.source, {
          answer: outcome.answer,
          optionLabel: outcome.optionLabel,
          optionScope: outcome.optionScope,
          transport: outcome.transport,
          confirmation: outcome.confirmation,
          note: outcome.note,
          at: outcome.at,
        }));
        if (wasVisible) {
          await this.answerPaseo(
            card,
            {
              behavior: "deny",
              selectedActionId: "deny",
              message: outcome.note ?? "Stopped by user in Paseo.",
              interrupt: true,
            },
            { warnOnFallback: false },
          );
        } else {
          this.emitResolved(card.id, card);
        }
      }
      if (this.pendingConfirmations.size > 0) this.startLoop({ skipImmediate: true });
    }
    return result;
  }

  /** The harness can no longer be trusted (frozen, closed, replaced): take every card down. */
  withdrawAll(reason: string): void {
    if (this.closed) return;
    // Nothing observes the harness any more, so no confirmation evidence can arrive for a row still waiting for it.
    this.settleStalePending(true);
    this.adapter.cancelPendingHookApprovals?.(this.session.state.binding.terminalId, reason, "fallback");
    for (const card of [...this.cards.values()]) {
      if (card.state === "open") void this.withdraw(card, `Card withdrawn: ${reason}; decide in the terminal`, `Card withdrawn: ${reason}; decide in the terminal`);
    }
  }

  close(): void {
    const wasClosed = this.closed;
    this.closed = true;
    this.cards.clear();
    this.pendingConfirmations.clear();
    this.confirmingNoticeActive = false;
    if (!wasClosed) {
      this.adapter.cancelPendingHookApprovals?.(this.session.state.binding.terminalId, "session_closed", "fallback");
      this.notifyChange();
    }
  }

  // ---- polling -------------------------------------------------------------------------------------------------

  private hasOpenCards(): boolean {
    for (const card of this.cards.values()) if (card.state === "open" || card.state === "resolving") return true;
    return false;
  }
  private hasHeldCards(): boolean {
    for (const card of this.cards.values()) if (card.state === "open" && !card.visible && card.hold > 0) return true;
    return false;
  }
  private isSuperseded(id: string): boolean {
    for (const card of this.cards.values()) {
      if (card.native.supersedes === id) return true;
    }
    return false;
  }
  private active(): boolean { return !this.closed && !this.session.isAborted && this.session.state.outcome === "active"; }

  private async sleep(ms: number): Promise<boolean> {
    const sleep = this.session.deps.approvalSleep ?? defaultSleep;
    await sleep(ms, this.session.signal);
    return this.active();
  }

  /** Immediate, 250 ms, 500 ms, then every second while blocked or cards are open. */
  private startLoop(options: { skipImmediate?: boolean } = {}): void {
    if (this.looping || !this.active()) return;
    this.looping = true;
    void (async () => {
      try {
        if (!options.skipImmediate) await this.pollSerial();
        for (const delay of BURST_DELAYS_MS) {
          if (!(await this.sleep(delay))) return;
          await this.pollSerial();
        }
        while (this.enabled !== "off" && (this.wasBlocked || this.hasOpenCards() || this.pendingConfirmations.size > 0)) {
          if (!(await this.sleep(STEADY_DELAY_MS))) return;
          await this.pollSerial();
        }
      } finally { this.looping = false; }
    })();
  }

  private pollSerial(): Promise<void> {
    const next = this.queue.catch(() => {}).then(() => this.pollNow());
    this.queue = next;
    return next;
  }

  private async pollNow(): Promise<void> {
    if (this.enabled !== "off" && this.active()) this.settleStalePending();
    if (this.enabled === "off" || !this.active() || !this.session.state.connected) return;
    const target = this.target();
    const snapshot = this.adapter.snapshotApprovals;
    if (!target || !snapshot) return;
    const generation = this.session.state.generation;
    let result: Awaited<ReturnType<NonNullable<HarnessAdapter["snapshotApprovals"]>>>;
    try { result = await snapshot.call(this.adapter, target, this.cursor, this.session.signal, this.approvalContext()); }
    catch (error) {
      // Identity trouble is the reconcile's to judge; anything else is retried by the next poll.
      const code = (error as { code?: unknown } | null)?.code;
      const identityTrouble = code === "ref_mismatch" || code === "identity_mismatch" || code === "no_session" ||
        /identity|mismatch/i.test(messageOf(error));
      const paneId = this.session.observation.paneId() ?? this.session.state.binding.terminalId;
      approvalsLog.warn(
        "snapshot_failed",
        {
          paneId,
          adapter: this.adapter.id,
          errorCode: extractErrorCode(error),
          identityTrouble,
        },
        { key: `snapshot_failed:${this.session.state.binding.terminalId}`, windowMs: 60_000, maxInWindow: 5 },
      );
      if (identityTrouble && this.active()) void this.session.live.reconcile();
      return;
    }
    if (this.closed || !this.session.current(generation)) return;
    if (result === "unsupported") { this.enabled = "off"; return; }
    const first = this.enabled !== "on";
    this.enabled = "on";
    if (first && this.session.state.status === "blocked") {
      // The legacy "needs approval in the terminal" notice is superseded by the cards.
      this.session.emit({ type: "session.notice", sessionId: this.sessionId, notice: {
        id: "blocked", severity: "warning", title: "Needs approval in the terminal", dismissed: true } });
    }
    await this.apply(result.pending, result.outcomes, result.cursor);
    if (this.session.state.status === "blocked") this.wasBlocked = true;
    if (this.wasBlocked || this.hasOpenCards() || this.pendingConfirmations.size > 0) this.startLoop({ skipImmediate: true });
  }

  private async apply(pending: PendingDecision[], outcomes: DecisionRecord[], cursor: number): Promise<void> {
    this.cursor = cursor;
    for (const record of [...outcomes].sort((a, b) => a.seq - b.seq)) await this.observeOutcome(record);
    const pendingIds = new Set(pending.map((entry) => entry.id));
    const supersededIds = new Set<string>();
    for (const entry of pending) {
      if (entry.supersedes) supersededIds.add(entry.supersedes);
    }
    for (const entry of pending) {
      const card = this.cards.get(entry.id);
      if (card) {
        if (card.state === "open" && !card.visible && card.hold > 0 && --card.hold === 0) {
          approvalsLog.warn("uncertain_reemitted", {
            paneId: this.session.observation.paneId() ?? this.session.state.binding.terminalId,
            adapter: this.adapter.id,
            channel: card.native.kind === "tool" ? (card.native.transport ?? "screen") : "screen",
            requestId: card.id,
          });
          this.reemit(card);
          this.notice("approval-uncertain", "warning", "Your decision may not have reached the agent",
            "The agent still shows the request, so the card is back. Decide again, or decide in the terminal.");
        }
      } else if (!this.decisions.some((stored) => stored.id === entry.id)) this.show(entry);
    }
    // Pending is authoritative: an open card the harness no longer lists was either replaced by a fuller card
    // or decided where we couldn't see it.
    for (const card of [...this.cards.values()]) {
      if (card.state === "open" && !pendingIds.has(card.id)) {
        const note = supersededIds.has(card.id)
          ? SUPERSEDED_WITHDRAW_NOTE
          : "Decided in the terminal; details were not retained";
        await this.withdraw(card, note, note);
      }
    }
  }

  private updatePendingConfirmation(record: DecisionRecord): void {
    const stored = this.decisions.find((entry) => entry.id === record.id);
    if (!stored) {
      if (record.confirmation !== "pending") this.pendingConfirmations.delete(record.id);
      return;
    }
    const nextConfirmation = record.confirmation ?? stored.data.confirmation;
    const nextTransport = record.transport ?? stored.data.transport;
    const nextNote = record.note ? record.note : stored.data.note;
    if (record.confirmation !== "pending") {
      this.pendingConfirmations.delete(record.id);
    }
    if (
      stored.data.confirmation === nextConfirmation &&
      stored.data.transport === nextTransport &&
      stored.data.note === nextNote
    ) {
      return;
    }
    const updated: DecisionRowData = {
      ...stored.data,
      ...(nextConfirmation !== undefined ? { confirmation: nextConfirmation } : {}),
      ...(nextTransport !== undefined ? { transport: nextTransport } : {}),
      ...(nextNote !== undefined ? { note: nextNote } : {}),
    };
    stored.data = updated;
    this.emitRow(record.id, updated);
    this.session.persist();
  }

  private async observeOutcome(record: DecisionRecord): Promise<void> {
    const card = this.cards.get(record.id);
    if (
      (!card || card.state === "resolved") &&
      record.source === "paseo" &&
      record.confirmation &&
      this.pendingConfirmations.has(record.id)
    ) {
      this.updatePendingConfirmation(record);
      return;
    }
    if (!card || card.state === "resolved" || card.state === "withdrawn") return;
    if (card.state === "resolving") { card.outcomeSeen = record; return; }
    if (record.outcome === "withdrawn") {
      const note = record.note ?? "Card withdrawn; decide in the terminal";
      await this.withdraw(card, note, note, { transport: record.transport });
      return;
    }
    if (record.source === "paseo") await this.settleOwn(card, record);
    else await this.external(card, record);
  }

  // ---- cards ---------------------------------------------------------------------------------------------------

  private show(entry: PendingDecision): void {
    const { request, headers, actionMap } = buildPermissionRequest(entry, { canAttachTerminal: this.canAttachTerminal() });
    const card: Card = { id: entry.id, native: entry, request, headers, actionMap, state: "open", visible: true, hold: 0, resolvedEmitted: false };
    this.cards.set(entry.id, card);
    this.session.emit({ type: "session.permission", sessionId: this.sessionId, request });
    this.notifyChange();
  }

  /** Paseo deletes a card the moment the user clicks; a refused decision needs the same card shown again. */
  private reemit(card: Card): void {
    card.state = "open";
    card.visible = true;
    card.hold = 0;
    card.resolvedEmitted = false;
    this.syncConfirmingNotice();
    this.session.emit({ type: "session.permission", sessionId: this.sessionId, request: card.request });
    this.notifyChange();
  }

  private emitResolved(permissionId: string, card?: Card): void {
    if (card) { if (card.resolvedEmitted) return; card.resolvedEmitted = true; }
    this.session.emit({ type: "session.permission_resolved", sessionId: this.sessionId, permissionId });
  }

  private notice(id: string, severity: "info" | "warning", title: string, description: string): void {
    this.session.emit({ type: "session.notice", sessionId: this.sessionId, notice: { id, severity, title, description } });
  }
  private noticeOnce(id: string, title: string, description: string): void {
    if (this.notices.has(id)) return;
    this.notices.add(id);
    this.notice(id, "info", title, description);
  }
  private showConfirmingNotice(): void {
    if (this.confirmingNoticeActive) return;
    this.confirmingNoticeActive = true;
    this.notice(
      ApprovalController.CONFIRMING_NOTICE_ID,
      "info",
      ApprovalController.CONFIRMING_NOTICE_TITLE,
      ApprovalController.CONFIRMING_NOTICE_DESCRIPTION,
    );
  }
  private syncConfirmingNotice(): void {
    if (!this.confirmingNoticeActive || this.hasHeldCards()) return;
    this.confirmingNoticeActive = false;
    this.session.emit({
      type: "session.notice",
      sessionId: this.sessionId,
      notice: {
        id: ApprovalController.CONFIRMING_NOTICE_ID,
        severity: "info",
        title: ApprovalController.CONFIRMING_NOTICE_TITLE,
        dismissed: true,
      },
    });
  }

  // ---- rows ----------------------------------------------------------------------------------------------------

  private emitRow(id: string, data: DecisionRowData): void {
    this.session.emit({ type: "timeline.item", sessionId: this.sessionId, timestamp: data.at, item: {
      type: "plugin", id, pluginId: DECISION_PLUGIN_ID, kind: DECISION_ROW_KIND, version: DECISION_ROW_VERSION,
      data: data as unknown as Record<string, never>,
    } });
  }

  /** Row first, then persistence: the record must outlive a reload even if the wire answer fails. */
  private record(card: Card, data: DecisionRowData): void {
    const list = this.decisions;
    const existing = list.findIndex((stored) => stored.id === card.id);
    if (existing >= 0) list.splice(existing, 1);
    list.push({ id: card.id, data });
    if (list.length > MAX_DECISIONS) {
      const evicted = list.splice(0, list.length - MAX_DECISIONS);
      for (const item of evicted) this.pendingConfirmations.delete(item.id);
    }
    if (data.confirmation === "pending") this.pendingConfirmations.set(card.id, this.clockNow());
    else this.pendingConfirmations.delete(card.id);
    this.emitRow(card.id, data);
    this.session.persist();
  }

  // ---- outcomes decided away from this Paseo click ----------------------------------------------------------------

  private settleCard(card: Card, state: "resolved" | "withdrawn"): void {
    card.state = state;
    card.hold = 0;
    if (this.cards.get(card.id) === card) {
      // Move settled cards to the newest end of the Map so pruning evicts the oldest-settled entries first.
      this.cards.delete(card.id);
      this.cards.set(card.id, card);
    }
    this.pruneSettledCards();
    this.notifyChange();
  }

  /** Evict oldest settled cards past {@link MAX_SETTLED_CARDS} while keeping every active or in-flight card intact. */
  private pruneSettledCards(): void {
    let settled = 0;
    for (const card of this.cards.values()) {
      if ((card.state === "resolved" || card.state === "withdrawn") && !card.answering) settled++;
    }
    let excess = settled - MAX_SETTLED_CARDS;
    if (excess <= 0) return;
    for (const [id, card] of this.cards) {
      if ((card.state !== "resolved" && card.state !== "withdrawn") || card.answering) continue;
      this.cards.delete(id);
      if (--excess === 0) break;
    }
  }

  /** Decided in the terminal (or by the harness itself): record it, then tell Paseo the truth. */
  private async external(card: Card, record: DecisionRecord, options: { inHandler?: boolean } = {}): Promise<void> {
    if (card.state === "resolved" || card.state === "withdrawn") return;
    if (!options.inHandler) card.answering = true;
    this.settleCard(card, "resolved");
    this.syncConfirmingNotice();
    this.record(card, buildDecisionRow(card, this.adapter.label, record.outcome as DecisionOutcome, record.source, {
      answer: record.answer,
      optionLabel: record.optionLabel,
      optionScope: record.optionScope,
      transport: record.transport,
      confirmation: record.confirmation,
      note: record.note,
      at: record.at,
    }));
    if (options.inHandler) { this.emitResolved(card.id, card); return; }
    await this.answerPaseo(card, buildPermissionResponse(card, record));
  }

  /** Our own decision landed but its reply was lost (uncertain write): the card is gone from Paseo already. */
  private async settleOwn(card: Card, record: DecisionRecord): Promise<void> {
    if (card.state === "resolved" || card.state === "withdrawn") return;
    this.settleCard(card, "resolved");
    this.syncConfirmingNotice();
    this.record(card, buildDecisionRow(card, this.adapter.label, record.outcome, record.source, {
      answer: record.answer,
      optionLabel: record.optionLabel,
      optionScope: record.optionScope,
      transport: record.transport,
      confirmation: record.confirmation,
      note: record.note,
      at: record.at,
    }));
    this.emitResolved(card.id, card);
    if (this.pendingConfirmations.size > 0) this.startLoop({ skipImmediate: true });
  }

  /** Settle an in-flight card from an outcome observed while its resolve was pending. */
  private async settleFromSeen(card: Card, seen: DecisionRecord): Promise<void> {
    card.outcomeSeen = undefined;
    if (seen.outcome === "withdrawn") {
      const note = seen.note ?? "Card withdrawn; decide in the terminal";
      await this.withdraw(card, note, note, { inHandler: true, transport: seen.transport });
    } else if (seen.source === "paseo") {
      await this.settleOwn(card, seen);
    } else {
      await this.external(card, seen, { inHandler: true });
    }
  }

  private async withdraw(
    card: Card,
    note: string,
    message: string,
    options: { inHandler?: boolean; transport?: ApprovalTransport } = {},
  ): Promise<void> {
    if (card.state === "resolved" || card.state === "withdrawn") return;
    const wasVisible = card.visible;
    const willAnswer = !(options.inHandler || !wasVisible);
    if (willAnswer) card.answering = true;
    this.settleCard(card, "withdrawn");
    this.syncConfirmingNotice();
    this.record(card, buildDecisionRow(card, this.adapter.label, "withdrawn", "system", {
      note,
      ...(options.transport !== undefined ? { transport: options.transport } : {}),
    }));
    if (!willAnswer) { this.emitResolved(card.id, card); return; }
    await this.answerPaseo(card, { behavior: "deny", message });
  }

  /**
   * Answer Paseo's own pending request with the true response; Paseo forwards it to `respond` below, which acknowledges
   * the already-decided id. Without a handle (or on failure) the bare resolution still clears the card.
   */
  private async answerPaseo(
    card: Card,
    response: ProviderPermissionResponse,
    options: { warnOnFallback?: boolean } = {},
  ): Promise<void> {
    card.answering = true;
    try {
      const paseo = this.session.deps.getPaseo?.() ?? null;
      if (paseo && this.agentId) {
        try {
          await paseo.agents.ref(this.agentId).respondToPermission({ requestId: card.id, response });
          // Normally the provider handler acknowledged it during the call; cover a path that never reached us.
          this.emitResolved(card.id, card);
          return;
        } catch { /* fall through to the direct resolution */ }
      }
      this.emitResolved(card.id, card);
      if (options.warnOnFallback !== false) {
        this.noticeOnce("decision-wire", "Paseo shows a generic outcome for a terminal decision",
          "The conversation lists what was decided, but Paseo's own record of this permission may say it was denied.");
      }
    } finally {
      card.answering = false;
      this.pruneSettledCards();
    }
  }

  // ---- Paseo's decision -----------------------------------------------------------------------------------------

  /** `session.permission` from Paseo: the user decided in Paseo (or Paseo is acknowledging a decision we made). */
  async respond(permissionId: string, response: ProviderPermissionResponse): Promise<void> {
    const card = this.cards.get(permissionId);
    if (card?.state !== "open") { this.emitResolved(permissionId, card); return; }
    if (
      card.native.kind === "tool" &&
      effectiveApprovalAllowScope(card.native) === "none" &&
      response.behavior === "allow" &&
      (response.selectedActionId === undefined || response.selectedActionId === "allow")
    ) {
      const channel = card.native.transport ?? "screen";
      approvalsLog.warn("decision_refused", {
        paneId: this.session.observation.paneId() ?? this.session.state.binding.terminalId,
        adapter: this.adapter.id,
        channel,
        requestId: permissionId,
        action: "allow",
        code: "allow_scope_none",
        ...(card.native.truncationReason ? { truncationReason: card.native.truncationReason } : {}),
      });
      if (channel === "screen") observability.recordApprovalScreenRefusal("allow_scope_none");
      const attachHint = this.canAttachTerminal() ? " (use Terminal from the chat input)" : "";
      const description = card.native.truncated
        ? card.native.truncationReason === "card_truncated"
          ? `This approval request was truncated on the card. Inspect and decide in the terminal${attachHint} or tap Deny.`
          : `Part of this approval dialog is cut off in the terminal. Inspect and decide in the terminal${attachHint} or tap Deny.`
        : `This prompt cannot be allowed from Paseo. Answer in the terminal${attachHint} or tap Deny.`;
      this.reemit(card);
      this.notice("approval-not-sent", "warning", "Your decision was not sent", description);
      return;
    }
    if (card.native.kind === "question" && card.native.capabilities?.answerable === false) {
      const channel = card.native.transport ?? "screen";
      approvalsLog.warn("decision_refused", {
        paneId: this.session.observation.paneId() ?? this.session.state.binding.terminalId,
        adapter: this.adapter.id,
        channel,
        requestId: permissionId,
        action: response.behavior,
        code: "question_read_only",
      });
      this.reemit(card);
      this.notice("approval-not-sent", "warning", "Answer in the terminal", readOnlyQuestionNotice(this.canAttachTerminal()));
      return;
    }
    const decision = parsePermissionDecision(card, response);
    if ("invalid" in decision) {
      if (card.native.kind === "tool") {
        const channel = card.native.transport ?? "screen";
        approvalsLog.warn("decision_refused", {
          paneId: this.session.observation.paneId() ?? this.session.state.binding.terminalId,
          adapter: this.adapter.id,
          channel,
          requestId: permissionId,
          action: response.behavior,
          code: "invalid_decision",
        });
        if (channel === "screen") observability.recordApprovalScreenRefusal("invalid_decision");
        this.notice("approval-not-sent", "warning", "Your decision was not sent", decision.invalid);
      } else {
        this.notice("approval-answer-invalid", "warning", "That answer could not be used", `${decision.invalid} The question is shown again.`);
      }
      this.reemit(card);
      return;
    }
    const target = this.target();
    const resolve = this.adapter.resolveApproval;
    card.state = "resolving";
    card.hold = 0;
    this.syncConfirmingNotice();
    this.notifyChange();
    let result: ResolveResult;
    if (!target || !resolve) {
      const channel = card.native.kind === "tool" ? (card.native.transport ?? "screen") : "screen";
      approvalsLog.warn("decision_refused", {
        paneId: this.session.observation.paneId() ?? this.session.state.binding.terminalId,
        adapter: this.adapter.id,
        channel,
        requestId: permissionId,
        action: decision.type,
        code: "unavailable",
        reason: !target ? "no_target" : "no_resolver",
      });
      if (channel === "screen") observability.recordApprovalScreenRefusal("unavailable");
      result = { type: "rejected", code: "unavailable", message: "The agent cannot be reached right now." };
    } else {
      try { result = await resolve.call(this.adapter, target, permissionId, decision, this.session.signal, this.approvalContext()); }
      catch (error) {
        const channel = card.native.kind === "tool" ? (card.native.transport ?? "screen") : "screen";
        approvalsLog.warn("resolve_error", {
          paneId: this.session.observation.paneId() ?? this.session.state.binding.terminalId,
          adapter: this.adapter.id,
          channel,
          requestId: permissionId,
          action: decision.type,
          errorCode: extractErrorCode(error),
          outcome: "uncertain",
        });
        if (channel === "screen") observability.recordApprovalScreenRefusal("uncertain");
        result = { type: "uncertain", message: messageOf(error) };
      }
    }
    if (this.closed || this.session.isAborted) return;
    if (card.state !== "resolving") { this.emitResolved(permissionId, card); return; }
    const seen = card.outcomeSeen;
    if (result.type === "resolved") {
      this.settleCard(card, "resolved");
      this.record(card, buildDecisionRow(card, this.adapter.label, result.outcome.outcome, result.outcome.source, {
        answer: result.outcome.answer,
        optionLabel: result.outcome.optionLabel ?? (decision.type === "allow" ? decision.option?.label : undefined),
        optionScope: result.outcome.optionScope ?? (decision.type === "allow" ? decision.option?.scope : undefined),
        transport: result.outcome.transport,
        confirmation: result.outcome.confirmation,
        note: result.outcome.note,
        at: result.outcome.at,
      }));
      this.emitResolved(permissionId, card);
      if (this.pendingConfirmations.size > 0) this.startLoop({ skipImmediate: true });
    } else if (result.type === "rejected" && result.code === "already_resolved" && result.outcome) {
      await this.external(card, result.outcome, { inHandler: true });
      if (result.outcome.source !== "paseo") {
        this.noticeOnce("decision-wire", "Paseo shows a generic outcome for a terminal decision",
          "The conversation lists what was decided, but Paseo's own record of this permission may show your click.");
      }
    } else if (result.type === "rejected" && result.stillPending === true) {
      if (seen) {
        // An outcome (e.g. hook timeout, disconnect, Stop, or terminal decision) arrived while
        // pre-fallback verification was in flight; settle from it instead of re-emitting a dead card.
        await this.settleFromSeen(card, seen);
        if (IDENTITY_REFUSALS.has(result.code)) void this.session.live.reconcile();
        if (seen.outcome === "withdrawn") this.startLoop();
      } else {
        // Pre-fallback verification failed with zero side effects: the hook request is still waiting,
        // so keep the card open and trigger a poll to refresh or withdraw if state changed.
        this.reemit(card);
        this.notice("approval-not-sent", "warning", "Your decision was not sent", result.message || "The agent refused it.");
        if (IDENTITY_REFUSALS.has(result.code)) void this.session.live.reconcile();
        this.startLoop();
      }
    } else if (result.type === "rejected" && result.code === "dialog_changed") {
      // Nothing was written; the next poll shows a fresh card for the request now on screen.
      const note = "Card withdrawn: the terminal now shows a different request";
      await this.withdraw(card, note, note, { inHandler: true });
      this.notice("approval-dialog-changed", "warning", "The request changed", result.message);
      this.startLoop();
    } else if (result.type === "rejected" && result.code === "not_pending" && (result.superseded || this.isSuperseded(permissionId))) {
      await this.withdraw(card, SUPERSEDED_WITHDRAW_NOTE, SUPERSEDED_WITHDRAW_NOTE, { inHandler: true });
    } else if (result.type === "rejected" && NO_LONGER_PENDING_REFUSALS.has(result.code)) {
      if (seen) {
        await this.settleFromSeen(card, seen);
      } else {
        const note = "Card withdrawn: this request is no longer waiting for approval";
        await this.withdraw(card, note, note, { inHandler: true });
        this.notice(
          "approval-no-longer-pending",
          "info",
          "No longer waiting for approval",
          result.message || "This request is no longer waiting for approval.",
        );
      }
    } else if (result.type === "rejected" && IDENTITY_REFUSALS.has(result.code)) {
      const note = "Card withdrawn: the agent changed; decide in the terminal";
      await this.withdraw(card, note, note, { inHandler: true });
      this.notice("approval-agent-changed", "warning", "The agent changed", "The agent changed; decide in the terminal.");
      void this.session.live.reconcile();
    } else if (result.type === "rejected") {
      if (seen) {
        await this.settleFromSeen(card, seen);
      } else {
        if (card.native.kind === "tool" && card.native.transport === "hook" && result.code !== "invalid_decision") {
          // The hook broker finalized and closed the waiting connection on this pre-write refusal,
          // so the hook card can no longer be answered; withdraw it cleanly instead of re-emitting.
          const note = result.message || "Card withdrawn: decision was not sent; decide in the terminal";
          await this.withdraw(card, note, note, { inHandler: true, transport: "hook" });
        } else {
          // Refused before anything was written: nothing happened, so the same card comes back.
          this.reemit(card);
        }
        this.notice("approval-not-sent", "warning", "Your decision was not sent",
          `${result.message || "The agent refused it."}${PRE_WRITE_REFUSALS.has(result.code) ? "" : ` (${result.code})`}`);
      }
    } else if (seen) {
      // The write was uncertain but a poll already saw how it ended.
      await this.settleFromSeen(card, seen);
    } else if (card.native.kind === "tool" && card.native.transport === "hook") {
      // A hook card whose delivery or post-fallback screen handoff ended uncertain is already finalized
      // in the broker and cannot be re-answered; withdraw immediately with an explicit warning.
      const note = result.message || "Your decision could not be confirmed; check the terminal";
      await this.withdraw(card, note, note, { inHandler: true, transport: "hook" });
      this.notice(
        "approval-uncertain",
        "warning",
        "Your decision may not have reached the agent",
        result.message || "Could not confirm whether your decision reached the agent. Check the terminal.",
      );
      this.startLoop();
    } else {
      card.state = "open";
      card.visible = false;
      card.hold = UNCERTAIN_POLLS;
      this.showConfirmingNotice();
      this.notifyChange();
      this.startLoop();
    }
  }
}
