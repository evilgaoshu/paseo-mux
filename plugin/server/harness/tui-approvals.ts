import { sleep as defaultSleep } from "../backend/async.js";
import { isTerminalOnlyConfirmScreen } from "../backend/screen-blocked.js";
import { createLogger, extractErrorCode } from "../log.js";
import { observability } from "../observability.js";
import type { ApprovalHarnessId } from "./approval-options.js";
import type { ProcessIdentityReadOptions } from "./process-identity.js";
import {
  isCutoffReplacementEligible,
  resetCutoffCandidateStability,
  stepCutoffReplacement,
} from "./tui-approval-cutoff-stability.js";
import {
  classifyAllowScopeDegradeReason,
  computeAllowScope,
  formatCardDetail,
  formatCardReason,
  parseDialog,
} from "./tui-approval-dialog.js";
import {
  DEFAULT_HOOK_ARRIVAL_WAIT_DELAYS_MS,
  buildHookEnrichedPresentation,
  matchesHookCommandOnScreen,
  queryLocalHookDetail,
  type HookApprovalDetailMatch,
  type TuiApprovalHookDetailSource,
} from "./tui-approval-hook.js";
import {
  readVisibleScreen,
  resolveTuiApproval,
  type SessionApprovalState,
  type TuiApprovalResolveConfig,
} from "./tui-approval-resolve.js";
import type {
  ApprovalAllowScope,
  ApprovalContext,
  ApprovalSnapshot,
  ConfigTarget,
  Decision,
  DecisionRecord,
  HarnessAdapter,
  PendingApproval,
  ResolveResult,
} from "./types.js";

const MAX_TRACKED_SESSIONS = 64;
const approvalsLog = createLogger("approvals");

export interface TuiApprovalOptions {
  /** Human-readable harness label shown as the permission card's tool name/title prefix. */
  readonly label: string;
  /** Explicit harness parser identifier; inferred strictly from `label` when omitted. */
  readonly harness?: ApprovalHarnessId;
  /** Key(s) sent via `pane.guarded_send_keys` when the user clicks Allow. Defaults to `["enter"]`. */
  readonly approveKeys?: readonly string[];
  /** Key(s) sent via `pane.guarded_send_keys` when the user clicks Deny. Defaults to `["esc"]`. */
  readonly denyKeys?: readonly string[];
  /** Optional sleep override for tests; defaults to `backend/async.js` sleep. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Optional clock override for tests; defaults to `Date.now`. */
  readonly now?: () => number;
  /** Optional agent-neutral hook detail source to enrich verified command approval cards (display only). */
  readonly hookDetailSource?: TuiApprovalHookDetailSource;
  /** Optional override for bounded wait delays before first card emission when local hooks are installed. */
  readonly hookWaitDelaysMs?: readonly number[];
  /** Optional injectable local OS process identity reader for tests (defaults to `processInstanceId`). */
  readonly readProcessInstanceId?: (pid: number, opts?: ProcessIdentityReadOptions) => Promise<string>;
  /** Optional override for arrow-navigation settle polling delays (ms) in tests. */
  readonly navSettleDelaysMs?: readonly number[];
  /**
   * Accept an explicit `decision.option` with `session` / non-trust `persistent` scope on a one-time card. Off by
   * default: until cards bind such actions 1:1, an explicit option may only be the card's own one-time yes or
   * workspace-trust answer.
   */
  readonly allowNonOnceOptionTargets?: boolean;
}

/**
 * Consecutive blocked polls with an unrecognised or unreadable screen required before emitting a
 * generic blind card. Waiting through the initial burst polls lets normal TUI loading frames
 * settle directly into a full dialog card without flashing a blind card, while persistently
 * unrecognised screens still surface a Deny-capable card promptly.
 */
export const UNRECOGNIZED_BLIND_CARD_POLLS = 3;

/**
 * Shared backend-driven TUI approval bridge for harnesses that display an interactive confirmation
 * prompt in the terminal (Allow = Enter on a one-time "yes", Deny = Esc).
 *
 * Before any key is written it re-verifies, live: the agent is still `blocked`, the foreground PID is
 * unchanged, the visible dialog is the very one the card showed (same question and context), and — for
 * Allow — the selection cursor sits on a one-time approval, never on "always" / "don't ask again".
 */
export function createTuiApprovalSupport(
  options: TuiApprovalOptions,
): Pick<HarnessAdapter, "snapshotApprovals" | "resolveApproval"> {
  const approveKeys = [...(options.approveKeys ?? ["enter"])];
  const denyKeys = [...(options.denyKeys ?? ["esc"])];
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const hookWaitDelaysMs = options.hookWaitDelaysMs ?? DEFAULT_HOOK_ARRIVAL_WAIT_DELAYS_MS;
  const adapterId = options.harness ?? "unknown";
  const resolveConfig: TuiApprovalResolveConfig = {
    label: options.label,
    harness: options.harness,
    approveKeys,
    denyKeys,
    sleep,
    hookDetailSource: options.hookDetailSource,
    readProcessInstanceId: options.readProcessInstanceId,
    navSettleDelaysMs: options.navSettleDelaysMs,
    allowNonOnceOptionTargets: options.allowNonOnceOptionTargets === true,
  };
  const sessions = new Map<string, SessionApprovalState>();

  const stateFor = (target: ConfigTarget, ctx: ApprovalContext): SessionApprovalState => {
    const key = `${ctx.pane.terminalId}\0${target.instanceId}`;
    let state = sessions.get(key);
    if (!state) {
      if (sessions.size >= MAX_TRACKED_SESSIONS) {
        const oldest = sessions.keys().next().value;
        if (oldest !== undefined) sessions.delete(oldest);
      }
      state = {
        nextId: 0,
        seq: 0,
        active: null,
        cutoffCandidate: null,
        lastResolvedKey: null,
        lastResolvedFingerprint: null,
        unrecognizedPolls: 0,
        outcomes: [],
      };
      sessions.set(key, state);
    }
    return state;
  };

  const outcomesAfter = (state: SessionApprovalState, cursor: number | null): DecisionRecord[] =>
    cursor === null ? [...state.outcomes] : state.outcomes.filter((record) => record.seq > cursor);

  return {
    async snapshotApprovals(
      target: ConfigTarget,
      cursor: number | null,
      signal?: AbortSignal,
      ctx?: ApprovalContext,
    ): Promise<ApprovalSnapshot | "unsupported"> {
      if (!ctx?.pane) return "unsupported";
      const state = stateFor(target, ctx);
      const snapshot = (): ApprovalSnapshot => ({
        pending: state.active ? [state.active.pending] : [],
        outcomes: outcomesAfter(state, cursor),
        cursor: state.seq,
        lost: false,
      });
      if (ctx.status !== "blocked") {
        state.active = null;
        state.cutoffCandidate = null;
        state.lastResolvedKey = null;
        state.lastResolvedFingerprint = null;
        state.unrecognizedPolls = 0;
        return snapshot();
      }
      const paneId = ctx.pane.paneId();
      if (!paneId) return { ...snapshot(), pending: [] };
      const activeAtStart = state.active;
      const seqAtStart = state.seq;
      const stateChanged = () => state.active !== activeAtStart || state.seq !== seqAtStart;
      let screenText = "";
      try {
        screenText = await readVisibleScreen(ctx, paneId, signal);
      } catch (error) {
        // Screen preview is best-effort; still show a card while the pane is genuinely blocked.
        approvalsLog.warn(
          "screen_read_failed",
          { paneId, adapter: adapterId, phase: "snapshot", errorCode: extractErrorCode(error) },
          { key: `screen_read:${paneId}`, windowMs: 60_000, maxInWindow: 5 },
        );
      }
      if (stateChanged()) return snapshot();
      let dialog = parseDialog(screenText, options.label, options.harness);
      const resolvedInEpisode = state.lastResolvedKey !== null || state.lastResolvedFingerprint !== null;
      // The dialog we just answered may still be on screen or mid-redraw until status leaves `blocked`.
      if (
        (dialog.key !== null && dialog.key === state.lastResolvedKey) ||
        (dialog.key === null && resolvedInEpisode)
      ) {
        state.cutoffCandidate = null;
        return { ...snapshot(), pending: [] };
      }
      const active = state.active;
      const prevScope: ApprovalAllowScope = active?.pending.allowScope ?? "none";
      const screenScope = computeAllowScope(dialog);
      const hookCardTruncated =
        active !== null &&
        active.hookDetail !== null &&
        active.truncated &&
        !dialog.truncated;
      const scopeReissue =
        active !== null &&
        active.key !== null &&
        dialog.key === active.key &&
        !hookCardTruncated &&
        screenScope !== "none" &&
        screenScope !== prevScope;
      // For hook-backed cards whose command exceeded card budget (card_truncated) while the screen itself was not
      // truncated, keep `active.truncated` stable so subsequent polls do not falsely flag truncationChanged.
      const screenTruncationDiffers =
        active !== null &&
        active.key !== null &&
        dialog.key !== null &&
        active.key === dialog.key &&
        (active.hookDetail === null
          ? active.truncated !== dialog.truncated || active.truncationReason !== dialog.truncationReason
          : dialog.truncated && (!active.truncated || (dialog.screenCutOff && active.truncationReason !== "screen_cutoff")));
      const dialogOptionsKey = dialog.optionsKey ?? null;
      const optionsKeyChanged =
        active !== null &&
        active.key !== null &&
        dialog.key !== null &&
        active.key === dialog.key &&
        dialogOptionsKey !== null &&
        active.optionsKey !== dialogOptionsKey;
      // Paseo never re-renders a card it already shows, so a different decision — including a blind card
      // (`active.key === null`) upgrading to a recognised dialog (`dialog.key !== null`), an actionable
      // scope change (`none -> once`, `none -> trust`, `once <-> trust`), a parsed option-list change
      // (`optionsKeyChanged`), or a dialog's cut-off/truncated state changing — must get a fresh `pending.id`.
      // A transient unrecognised flicker after a recognised card (`active.key !== null`, `dialog.key === null`),
      // a non-truncated drop to `"none"` (`once -> none`, `trust -> none`), cursor movement on the same dialog,
      // and repeated unrecognised frames (`null` -> `null`) keep their existing id and fixed `allowScope`.
      const sameDecision =
        active !== null &&
        !scopeReissue &&
        !screenTruncationDiffers &&
        !optionsKeyChanged &&
        (dialog.key === null || (active.key !== null && active.key === dialog.key));

      let lateHookUpgradeMatch: HookApprovalDetailMatch | null = null;
      if (
        active &&
        sameDecision &&
        active.hookDetail === null &&
        active.truncated &&
        active.truncationReason === "screen_cutoff" &&
        dialog.key !== null &&
        dialog.commandCandidate !== null &&
        options.hookDetailSource
      ) {
        // Late hook arrival for a cut-off screen-only card: NEVER mutate under the same `pending.id`;
        // instead check once (no wait) and supersede with a fresh `pending.id` if a verified match arrived.
        const lateLookup = await queryLocalHookDetail(options.hookDetailSource, target, ctx, paneId, signal, adapterId);
        if (stateChanged()) return snapshot();
        if (lateLookup.status === "matched") {
          if (matchesHookCommandOnScreen(dialog, lateLookup.detail.command)) {
            lateHookUpgradeMatch = lateLookup.detail;
          } else {
            approvalsLog.warn(
              "hook_detail_skipped",
              { paneId, adapter: adapterId, detailStatus: "unavailable", reason: "command_not_on_screen" },
              { key: `hook_detail:${paneId}:command_not_on_screen`, windowMs: 60_000, maxInWindow: 3 },
            );
          }
        }
      }

      if (active && sameDecision && !lateHookUpgradeMatch) {
        // An unrecognised frame or failed read (`dialog.key === null`) is unknown rather than proof the screen
        // returned to `active.key`: reset only `stablePolls` so alternating frames cannot defeat the wait bounds.
        state.cutoffCandidate =
          dialog.key === null
            ? resetCutoffCandidateStability(state.cutoffCandidate)
            : null;
        if (dialog.key !== null) state.unrecognizedPolls = 0;
        // Same blocked dialog episode (spinner, status bar redraw, or transient unrecognised flicker): keep `pending.id`
        // and `allowScope` stable. For hook-backed cards, NEVER silently swap card content under the same `pending.id`.
        if (active.hookDetail !== null) {
          return snapshot();
        }
        const nextReason = formatCardReason(dialog);
        const nextDetail = formatCardDetail(dialog);
        const keepTitle = active.key !== null && dialog.key === null;
        const nextPending: PendingApproval = {
          ...active.pending,
          title: keepTitle ? active.pending.title : dialog.title,
          ...(nextReason && !keepTitle ? { reason: nextReason } : {}),
        };
        if (!keepTitle) {
          if (dialog.options.length > 0) {
            nextPending.options = dialog.options;
            if (dialog.optionsKey) nextPending.optionsKey = dialog.optionsKey;
            nextPending.optionsNavigable = dialog.optionsNavigable === true;
          } else {
            delete nextPending.options;
            delete nextPending.optionsKey;
            delete nextPending.optionsNavigable;
          }
          if (nextDetail) {
            nextPending.detail = nextDetail;
          } else {
            delete nextPending.detail;
          }
          if (dialog.truncated) {
            nextPending.truncated = true;
            if (dialog.truncationReason) nextPending.truncationReason = dialog.truncationReason;
          } else {
            delete nextPending.truncated;
            delete nextPending.truncationReason;
          }
        }
        state.active = {
          key: active.key,
          titleLine: active.titleLine,
          optionsKey: active.optionsKey,
          truncated: active.truncated,
          ...(active.truncationReason ? { truncationReason: active.truncationReason } : {}),
          hookDetail: null,
          pending: nextPending,
        };
        return snapshot();
      }

      let matchedHook: HookApprovalDetailMatch | null = lateHookUpgradeMatch;
      let checkedCutoffHook = false;
      if (
        !matchedHook &&
        active !== null &&
        isCutoffReplacementEligible(
          {
            key: active.key,
            titleLine: active.titleLine,
            title: active.pending.title,
            optionsKey: active.optionsKey,
            truncated: active.truncated,
            truncationReason: active.truncationReason,
            allowScope: prevScope,
            hasHookDetail: active.hookDetail !== null,
          },
          {
            key: dialog.key,
            titleLine: dialog.titleLine ?? null,
            title: dialog.title,
            optionsKey: dialogOptionsKey,
            truncated: dialog.truncated,
            screenCutOff: dialog.screenCutOff === true,
            truncationReason: dialog.truncationReason,
            allowScope: screenScope,
          },
        )
      ) {
        // Verified hook details bypass the cut-off stability wait immediately.
        if (dialog.commandCandidate !== null && options.hookDetailSource) {
          checkedCutoffHook = true;
          const hookLookup = await queryLocalHookDetail(options.hookDetailSource, target, ctx, paneId, signal, adapterId);
          if (stateChanged()) return snapshot();
          if (hookLookup.status === "matched") {
            if (matchesHookCommandOnScreen(dialog, hookLookup.detail.command)) {
              matchedHook = hookLookup.detail;
            } else {
              approvalsLog.warn(
                "hook_detail_skipped",
                { paneId, adapter: adapterId, detailStatus: "unavailable", reason: "command_not_on_screen" },
                { key: `hook_detail:${paneId}:command_not_on_screen`, windowMs: 60_000, maxInWindow: 3 },
              );
            }
          }
        }
        if (!matchedHook) {
          const step = stepCutoffReplacement(state.cutoffCandidate, dialog.key!, now());
          if (step.action === "defer") {
            state.cutoffCandidate = step.next;
            state.unrecognizedPolls = 0;
            // Keep `state.active` (id, key, pending) completely unchanged while waiting so a stale card
            // is never rebound to a different request and any click on it refuses with zero keys sent.
            return snapshot();
          }
        }
      }
      state.cutoffCandidate = null;

      if (dialog.key === null) {
        if (isTerminalOnlyConfirmScreen(screenText)) {
          state.unrecognizedPolls = UNRECOGNIZED_BLIND_CARD_POLLS;
        } else {
          state.unrecognizedPolls += 1;
          if (state.unrecognizedPolls < UNRECOGNIZED_BLIND_CARD_POLLS) {
            return { ...snapshot(), pending: [] };
          }
        }
      } else {
        state.unrecognizedPolls = 0;
      }

      if (!matchedHook && !checkedCutoffHook && dialog.key !== null && dialog.commandCandidate !== null && options.hookDetailSource) {
        let lookup = await queryLocalHookDetail(options.hookDetailSource, target, ctx, paneId, signal, adapterId);
        if (stateChanged()) return snapshot();
        let waited = false;
        if (lookup.status === "none" && lookup.hooksInstalled && hookWaitDelaysMs.length > 0) {
          for (const delayMs of hookWaitDelaysMs) {
            if (signal?.aborted) break;
            try {
              await sleep(delayMs, signal);
            } catch {
              if (stateChanged()) return snapshot();
              break;
            }
            if (stateChanged()) return snapshot();
            if (signal?.aborted) break;
            waited = true;
            lookup = await queryLocalHookDetail(options.hookDetailSource, target, ctx, paneId, signal, adapterId);
            if (stateChanged()) return snapshot();
            if (lookup.status !== "none") break;
          }
        }
        if (waited && !signal?.aborted) {
          // Re-read the live screen after a bounded wait so we only match against what is currently visible.
          try {
            const refreshedScreen = await readVisibleScreen(ctx, paneId, signal);
            if (stateChanged()) return snapshot();
            const refreshed = parseDialog(refreshedScreen, options.label, options.harness);
            if (
              refreshed.key === null ||
              refreshed.key === state.lastResolvedKey ||
              refreshed.key !== dialog.key
            ) {
              // The prompt disappeared, was already resolved, or changed during the bounded wait:
              // never emit a blind/unchecked card from this path; let the next poll run the full checks.
              return { ...snapshot(), pending: [] };
            }
            dialog = refreshed;
          } catch (error) {
            if (stateChanged()) return snapshot();
            // If re-read fails after waiting, fail closed and fall back to screen without hook detail.
            approvalsLog.warn(
              "screen_read_failed",
              { paneId, adapter: adapterId, phase: "hook_wait_refresh", errorCode: extractErrorCode(error) },
              { key: `screen_read_refresh:${paneId}`, windowMs: 60_000, maxInWindow: 5 },
            );
            lookup = { status: "unavailable" };
          }
        }
        if (lookup.status === "matched") {
          if (matchesHookCommandOnScreen(dialog, lookup.detail.command)) {
            matchedHook = lookup.detail;
          } else {
            approvalsLog.warn(
              "hook_detail_skipped",
              { paneId, adapter: adapterId, detailStatus: "unavailable", reason: "command_not_on_screen" },
              { key: `hook_detail:${paneId}:command_not_on_screen`, windowMs: 60_000, maxInWindow: 3 },
            );
          }
        }
      }

      const hookPresentation = matchedHook ? buildHookEnrichedPresentation(dialog, matchedHook) : null;
      const effectiveReason = hookPresentation ? hookPresentation.reason : formatCardReason(dialog);
      const effectiveDetail = hookPresentation ? hookPresentation.detail : formatCardDetail(dialog);
      const effectiveTruncated = hookPresentation ? hookPresentation.truncated : dialog.truncated;
      const effectiveTruncationReason = hookPresentation ? hookPresentation.truncationReason : dialog.truncationReason;
      const effectiveScope = hookPresentation ? hookPresentation.allowScope : computeAllowScope(dialog);
      const overviewSummarySource = hookPresentation?.overviewSummarySource;

      const upgradedFromTruncated = Boolean(
        active?.key &&
          active.truncated &&
          !effectiveTruncated &&
          dialog.key?.endsWith(active.key),
      );
      const supersededId =
        active &&
        dialog.key !== null &&
        (active.key === null ||
          scopeReissue ||
          screenTruncationDiffers ||
          optionsKeyChanged ||
          upgradedFromTruncated ||
          Boolean(lateHookUpgradeMatch))
          ? active.pending.id
          : undefined;
      const pendingId = `tui-approval:${++state.nextId}:${dialog.fingerprint.slice(0, 8)}`;
      if (effectiveScope === "none") {
        const degradeReason =
          classifyAllowScopeDegradeReason(dialog, {
            truncated: effectiveTruncated,
            truncationReason: effectiveTruncationReason,
          }) ?? "unrecognized_options";
        observability.recordApprovalDegraded(degradeReason, dialog.key === null);
        approvalsLog.warn(
          "card_degraded",
          {
            paneId,
            adapter: adapterId,
            channel: "screen",
            requestId: pendingId,
            allowScope: "none",
            reason: degradeReason,
            ...(effectiveTruncationReason ? { truncationReason: effectiveTruncationReason } : {}),
            optionCount: dialog.options.length,
            ambiguousCursor: dialog.ambiguousCursor === true,
          },
          { key: `degraded:${paneId}:${degradeReason}`, windowMs: 60_000, maxInWindow: 10 },
        );
      } else if (dialog.ambiguousCursor === true) {
        approvalsLog.warn(
          "card_ambiguous_cursor",
          {
            paneId,
            adapter: adapterId,
            channel: "screen",
            requestId: pendingId,
            allowScope: effectiveScope,
            optionCount: dialog.options.length,
          },
          { key: `ambiguous_cursor:${paneId}`, windowMs: 60_000, maxInWindow: 10 },
        );
      }
      state.cutoffCandidate = null;
      state.lastResolvedKey = null;
      state.lastResolvedFingerprint = null;
      state.active = {
        key: dialog.key,
        titleLine: dialog.titleLine ?? null,
        optionsKey: dialog.optionsKey ?? null,
        truncated: effectiveTruncated,
        ...(effectiveTruncationReason ? { truncationReason: effectiveTruncationReason } : {}),
        hookDetail: matchedHook ? { recordId: matchedHook.recordId, command: matchedHook.command } : null,
        pending: {
          id: pendingId,
          kind: "tool",
          toolName: options.label,
          title: dialog.title,
          allowScope: effectiveScope,
          transport: "screen",
          ...(effectiveReason ? { reason: effectiveReason } : {}),
          ...(effectiveDetail ? { detail: effectiveDetail } : {}),
          ...(overviewSummarySource ? { overviewSummarySource } : {}),
          ...(dialog.options.length > 0
            ? {
                options: dialog.options,
                ...(dialog.optionsKey ? { optionsKey: dialog.optionsKey } : {}),
                optionsNavigable: dialog.optionsNavigable === true,
              }
            : {}),
          ...(effectiveTruncated
            ? { truncated: true, ...(effectiveTruncationReason ? { truncationReason: effectiveTruncationReason } : {}) }
            : {}),
          ...(supersededId ? { supersedes: supersededId } : {}),
          createdAt: new Date().toISOString(),
        },
      };
      return snapshot();
    },

    async resolveApproval(
      target: ConfigTarget,
      id: string,
      decision: Decision,
      signal?: AbortSignal,
      ctx?: ApprovalContext,
    ): Promise<ResolveResult> {
      if (!ctx?.pane) {
        return { type: "rejected", code: "unavailable", message: "Terminal observation is unavailable." };
      }
      return resolveTuiApproval(resolveConfig, stateFor(target, ctx), target, id, decision, ctx, signal);
    },
  };
}
