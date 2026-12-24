import { readOnlyQuestionNotice } from "../../approvals-questions.js";
import { createLogger } from "../../log.js";
import { observability } from "../../observability.js";
import { readVisibleScreen } from "../tui-approval-resolve.js";
import { createTuiApprovalSupport, type TuiApprovalOptions } from "../tui-approvals.js";
import type {
  ApprovalContext, ApprovalSnapshot, ConfigTarget, DecisionRecord,
  HarnessAdapter, PendingQuestion, PendingQuestionItem, ResolveResult,
} from "../types.js";
import {
  isSyntheticAgyQuestionOptionLabel, parseAgyQuestionDialog, type ParsedAgyQuestionDialog,
} from "./question-parse.js";

const MAX_TRACKED_SESSIONS = 64;
const MAX_RETAINED_OUTCOMES = 32;
const QUESTION_OVERVIEW_SUMMARY = "Question awaiting answer";
const READ_ONLY_QUESTION_CAPABILITIES = {
  answerable: false, allowOther: false, allowEmpty: false, dismissLabel: null, dismissBehavior: "none",
} as const;

const approvalsLog = createLogger("approvals");

interface ActiveAgyQuestion {
  readonly id: string;
  readonly key: string;
  readonly optionsKey: string;
  readonly truncated: boolean;
  readonly card: PendingQuestion;
}

interface SessionAgyQuestionState {
  nextId: number;
  seq: number;
  active: ActiveAgyQuestion | null;
  hadApprovalActive: boolean;
  approvalCursor: number | null;
  outcomes: DecisionRecord[];
}

type CachedScreenRead = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: unknown };

function withCachedScreenRead(ctx: ApprovalContext, paneId: string, cached: CachedScreenRead): ApprovalContext {
  let consumed = false;
  return {
    ...ctx,
    pane: {
      ...ctx.pane,
      request: ((method, params, options) => {
        if (!consumed && method === "pane.read") {
          consumed = true;
          return cached.ok
            ? Promise.resolve({ type: "pane_read", read: { pane_id: paneId, text: cached.text } })
            : Promise.reject(cached.error);
        }
        return ctx.pane.request(method, params, options);
      }) as typeof ctx.pane.request,
    },
  };
}

function outcomesAfter(state: SessionAgyQuestionState, cursor: number | null): { outcomes: DecisionRecord[]; lost: boolean } {
  if (cursor === null) return { outcomes: [...state.outcomes], lost: false };
  const lost = state.outcomes.length > 0 && state.outcomes[0]!.seq > cursor + 1;
  return { outcomes: state.outcomes.filter((record) => record.seq > cursor), lost };
}

function absorbApprovalOutcomes(state: SessionAgyQuestionState, approvalOutcomes: readonly DecisionRecord[]): void {
  for (const rec of [...approvalOutcomes].sort((a, b) => a.seq - b.seq)) {
    state.outcomes.push({ ...rec, seq: ++state.seq });
    if (state.outcomes.length > MAX_RETAINED_OUTCOMES) {
      state.outcomes.splice(0, state.outcomes.length - MAX_RETAINED_OUTCOMES);
    }
  }
}

function buildAgyQuestionDescription(parsed: ParsedAgyQuestionDialog, canAttachTerminal: boolean): string {
  const hint = canAttachTerminal ? " (use Terminal from the chat input)" : "";
  if (parsed.truncated) return `Part of this question is cut off in the terminal. Answer in the terminal${hint}.`;
  if (parsed.multiQuestion) return `Multi-question prompts can only be answered in the terminal${hint}.`;
  if (parsed.multiSelect) return `Multi-select questions can only be answered in the terminal${hint}.`;
  return readOnlyQuestionNotice(canAttachTerminal);
}

function screenOptionsToItems(parsed: ParsedAgyQuestionDialog): PendingQuestionItem["options"] {
  const real = parsed.options.filter((opt) => !opt.synthetic && !isSyntheticAgyQuestionOptionLabel(opt.label));
  return (real.length > 0 ? real : parsed.options).map((opt) => ({
    label: opt.label,
    ...(opt.description ? { description: opt.description } : {}),
  }));
}

/**
 * Compose Antigravity (`agy`) TUI decision support: runs read-only question detection before
 * tool-approval parsing so interactive questions never become `Allow once` / `Deny` approval cards
 * and never send answer, toggle, or skip (`Esc`) keys from Paseo.
 */
export function createAgyTuiDecisionSupport(
  options: Omit<TuiApprovalOptions, "label" | "harness"> = {},
): Pick<HarnessAdapter, "snapshotApprovals" | "resolveApproval"> {
  const approvalSupport = createTuiApprovalSupport({
    ...options,
    label: "Antigravity",
    harness: "agy",
    allowNonOnceOptionTargets: options.allowNonOnceOptionTargets ?? true,
  });
  const sessions = new Map<string, SessionAgyQuestionState>();

  const stateFor = (target: ConfigTarget, ctx: ApprovalContext): SessionAgyQuestionState => {
    const key = `${ctx.pane.terminalId}\0${target.instanceId}`;
    let state = sessions.get(key);
    if (!state) {
      if (sessions.size >= MAX_TRACKED_SESSIONS) {
        const oldest = sessions.keys().next().value;
        if (oldest !== undefined) sessions.delete(oldest);
      }
      state = { nextId: 0, seq: 0, active: null, hadApprovalActive: false, approvalCursor: null, outcomes: [] };
      sessions.set(key, state);
    }
    return state;
  };

  return {
    async snapshotApprovals(target, cursor, signal, ctx): Promise<ApprovalSnapshot | "unsupported"> {
      if (!ctx?.pane) return "unsupported";
      const state = stateFor(target, ctx);
      const paneId = ctx.pane.paneId();

      let cachedRead: CachedScreenRead | null = null;
      if (ctx.status === "blocked" && paneId) {
        try {
          cachedRead = { ok: true, text: await readVisibleScreen(ctx, paneId, signal) };
        } catch (error) {
          cachedRead = { ok: false, error };
        }
        if (!cachedRead.ok && state.active) {
          // A failed read is `unknown`: preserve the active question card instead of clearing or falling through.
          const { outcomes, lost } = outcomesAfter(state, cursor);
          return { pending: [state.active.card], outcomes, cursor: state.seq, lost };
        }
        const parsed = cachedRead.ok ? parseAgyQuestionDialog(cachedRead.text) : null;
        if (parsed) {
          let approvalLost = false;
          if (state.hadApprovalActive && approvalSupport.snapshotApprovals) {
            const reset = await approvalSupport.snapshotApprovals(target, state.approvalCursor, signal, { ...ctx, status: "working" });
            if (reset !== "unsupported") {
              absorbApprovalOutcomes(state, reset.outcomes);
              state.approvalCursor = reset.cursor;
              approvalLost = reset.lost;
            }
            state.hadApprovalActive = false;
          }

          let active = state.active;
          const sameActiveCard =
            active !== null &&
            active.key === parsed.key &&
            active.optionsKey === parsed.optionsKey &&
            active.truncated === parsed.truncated;

          if (!sameActiveCard) {
            const id = `tui-question:${++state.nextId}:${parsed.key.slice(0, 8)}`;
            const item: PendingQuestionItem = {
              id: "q1",
              question: parsed.question,
              header: parsed.header,
              options: screenOptionsToItems(parsed),
              multi: parsed.multiSelect,
            };
            const card: PendingQuestion = {
              id,
              kind: "question",
              toolName: "Question",
              questions: [item],
              capabilities: READ_ONLY_QUESTION_CAPABILITIES,
              transport: "screen",
              description: buildAgyQuestionDescription(parsed, ctx.capabilities?.terminalAttach === true),
              ...(parsed.truncated ? { truncated: true, truncationReason: parsed.truncationReason } : {}),
              ...(active && active.key === parsed.key ? { supersedes: active.id } : {}),
              overviewSummary: QUESTION_OVERVIEW_SUMMARY,
              redactDecisionRow: true,
              createdAt: new Date().toISOString(),
            };
            active = { id, key: parsed.key, optionsKey: parsed.optionsKey, truncated: parsed.truncated, card };
            state.active = active;
          }

          const { outcomes, lost } = outcomesAfter(state, cursor);
          return { pending: [active!.card], outcomes, cursor: state.seq, lost: lost || approvalLost };
        }
      }

      state.active = null;
      const approvalCtx = cachedRead && paneId ? withCachedScreenRead(ctx, paneId, cachedRead) : ctx;
      const snap = await approvalSupport.snapshotApprovals!(target, state.approvalCursor, signal, approvalCtx);
      if (snap === "unsupported") return "unsupported";
      absorbApprovalOutcomes(state, snap.outcomes);
      state.approvalCursor = snap.cursor;
      state.hadApprovalActive = snap.pending.length > 0;
      const { outcomes, lost } = outcomesAfter(state, cursor);
      return { pending: snap.pending, outcomes, cursor: state.seq, lost: lost || snap.lost };
    },

    async resolveApproval(target, id, decision, signal, ctx): Promise<ResolveResult> {
      if (!id.startsWith("tui-question:")) {
        return approvalSupport.resolveApproval!(target, id, decision, signal, ctx);
      }
      if (!ctx?.pane) {
        return { type: "rejected", code: "unavailable", message: "Terminal observation is unavailable." };
      }
      const state = stateFor(target, ctx);
      const paneId = ctx.pane.paneId() ?? ctx.pane.terminalId;
      const active = state.active;
      const isActive = active !== null && active.id === id;
      const superseded = !isActive && active?.card.supersedes === id;
      const code = isActive ? "question_read_only" : "not_pending";
      const reason = isActive ? "question_read_only" : superseded ? "superseded" : "not_active";
      observability.recordApprovalScreenRefusal(code);
      approvalsLog.warn("screen_resolve_refused", {
        paneId, adapter: "agy", channel: "screen", requestId: id, action: decision.type, code, reason,
      });
      return isActive
        ? { type: "rejected", code, message: readOnlyQuestionNotice(ctx.capabilities?.terminalAttach === true), stillPending: true }
        : { type: "rejected", code, message: "This question is no longer active.", ...(superseded ? { superseded: true } : {}) };
    },
  };
}
