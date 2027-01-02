import { remoteHostOf } from "../../../shared/remote.js";
import { readOnlyQuestionNotice } from "../../approvals-questions.js";
import { sleep as defaultSleep } from "../../backend/async.js";
import { isOptionLabelTruncated } from "../approval-options.js";
import { parseDialog } from "../tui-approval-dialog.js";
import { readVisibleScreen } from "../tui-approval-resolve.js";
import { createTuiApprovalSupport, type TuiApprovalOptions } from "../tui-approvals.js";
import type {
  ApprovalContext, ApprovalSnapshot, ConfigTarget, DecisionRecord,
  HarnessAdapter, PendingQuestion, PendingQuestionItem, ResolveResult,
} from "../types.js";
import {
  isSyntheticQuestionOptionLabel,
  parseClaudeQuestionDialog,
  type ParsedClaudeQuestionDialog,
} from "./ask-user-question-parse.js";
import {
  pushQuestionOutcome,
  resolveClaudeQuestion,
  type BoundClaudeQuestionOption,
  type ClaudeQuestionResolveConfig,
  type SessionQuestionState,
} from "./ask-user-question-resolve.js";
import { labelsJoinUnambiguously } from "./ask-user-question-ticks.js";
import {
  bindScreenToTranscriptQuestion,
  readPendingClaudeTranscriptQuestion,
  type TranscriptAskReadResult,
} from "./ask-user-question-transcript.js";

interface TrackedSessionQuestionState extends SessionQuestionState {
  lastResolvedToolUseId: string | null;
  lastResolvedAt: number;
}

/**
 * How long after an answer the answered dialog, or a screen nobody recognises, is taken for the old dialog closing. After
 * that the terminal really is waiting: hiding it any longer leaves the chat "working" with no card and no hint.
 */
export const ANSWERED_DIALOG_SETTLE_MS = 4_000;

function clearResolvedSuppression(state: TrackedSessionQuestionState): void {
  state.lastResolvedKey = null;
  state.lastResolvedToolUseId = null;
}

const MAX_TRACKED_SESSIONS = 64;
const QUESTION_OVERVIEW_SUMMARY = "Question awaiting answer";
const READ_ONLY_QUESTION_CAPABILITIES = {
  answerable: false, allowOther: false, allowEmpty: false, dismissLabel: null, dismissBehavior: "none",
} as const;
const ANSWERABLE_QUESTION_CAPABILITIES = {
  answerable: true, allowOther: false, allowEmpty: false, dismissLabel: null, dismissBehavior: "none",
} as const;

const norm = (value: string): string => value.replace(/\s+/g, "").toLowerCase();

function buildQuestionDescription(parsed: ParsedClaudeQuestionDialog, canAttachTerminal: boolean): string {
  const hint = canAttachTerminal ? " (use Terminal from the chat input)" : "";
  if (parsed.truncated) return `Part of this question is cut off in the terminal. Answer in the terminal${hint}.`;
  if (parsed.multiQuestion) return `This multi-question prompt can only be answered in the terminal${hint}.`;
  if (parsed.multiSelect) return `Multi-select questions can only be answered in the terminal${hint}.`;
  return readOnlyQuestionNotice(canAttachTerminal);
}

function screenOptionsToItems(parsed: ParsedClaudeQuestionDialog): PendingQuestionItem["options"] {
  const real = parsed.options.filter((opt) => !opt.synthetic && !isSyntheticQuestionOptionLabel(opt.label));
  return (real.length > 0 ? real : parsed.options).map((opt) => {
    const desc = opt.continuationLines.join(" ").trim();
    return { label: opt.label, ...(desc ? { description: desc } : {}) };
  });
}

function outcomesAfter(state: SessionQuestionState, cursor: number | null): { outcomes: DecisionRecord[]; lost: boolean } {
  if (cursor === null) return { outcomes: [...state.outcomes], lost: false };
  const lost = state.outcomes.length > 0 && state.outcomes[0]!.seq > cursor + 1;
  return { outcomes: state.outcomes.filter((record) => record.seq > cursor), lost };
}

function absorbApprovalOutcomes(state: SessionQuestionState, approvalOutcomes: readonly DecisionRecord[]): void {
  for (const rec of [...approvalOutcomes].sort((a, b) => a.seq - b.seq)) {
    pushQuestionOutcome(state, { ...rec, seq: ++state.seq });
  }
}

/** Compose Claude Code TUI decision support: runs `AskUserQuestion` detection before tool approvals. */
export function createClaudeTuiDecisionSupport(
  options: Omit<TuiApprovalOptions, "label" | "harness">,
): Pick<HarnessAdapter, "snapshotApprovals" | "resolveApproval"> {
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const approvalSupport = createTuiApprovalSupport({ ...options, label: "Claude Code", harness: "claude" });
  const resolveConfig: ClaudeQuestionResolveConfig = {
    sleep,
    readProcessInstanceId: options.readProcessInstanceId,
    navSettleDelaysMs: options.navSettleDelaysMs,
  };
  const sessions = new Map<string, TrackedSessionQuestionState>();

  const stateFor = (target: ConfigTarget, ctx: ApprovalContext): TrackedSessionQuestionState => {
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
        lastResolvedKey: null,
        lastResolvedToolUseId: null,
        lastResolvedAt: 0,
        hadApprovalActive: false,
        approvalCursor: null,
        outcomes: [],
      };
      sessions.set(key, state);
    }
    return state;
  };

  return {
    async snapshotApprovals(target, cursor, signal, ctx): Promise<ApprovalSnapshot | "unsupported"> {
      if (!ctx?.pane) return "unsupported";
      const state = stateFor(target, ctx);
      const paneId = ctx.pane.paneId();

      if (ctx.status !== "blocked") {
        clearResolvedSuppression(state);
      }

      if (ctx.status === "blocked" && paneId) {
        const screen = await readVisibleScreen(ctx, paneId, signal).catch(() => null);
        if (screen === null && state.active) {
          // A failed read is `unknown`: preserve the active question card instead of clearing/falling through.
          const { outcomes, lost } = outcomesAfter(state, cursor);
          return { pending: [state.active.card], outcomes, cursor: state.seq, lost };
        }
        const parsed = screen !== null ? parseClaudeQuestionDialog(screen) : null;
        const settling = state.lastResolvedKey !== null && now() - state.lastResolvedAt < ANSWERED_DIALOG_SETTLE_MS;
        if (parsed) {
          const isRemote = remoteHostOf(paneId) !== null;
          let prefetchedTx: TranscriptAskReadResult | null = null;
          if (settling && parsed.key === state.lastResolvedKey) {
            let isNewLocalQuestion = false;
            if (!isRemote && state.lastResolvedToolUseId !== null) {
              prefetchedTx = await readPendingClaudeTranscriptQuestion({ paneId, ref: target.ref, cwd: ctx.cwd, host: ctx.host, signal });
              isNewLocalQuestion =
                prefetchedTx.status === "found" && prefetchedTx.pending.toolUseId !== state.lastResolvedToolUseId;
            }
            if (!isNewLocalQuestion) {
              const { outcomes, lost } = outcomesAfter(state, cursor);
              return { pending: [], outcomes, cursor: state.seq, lost };
            }
          }
          clearResolvedSuppression(state);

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

          const visibleReal = parsed.options.filter((opt) => !opt.synthetic && !isSyntheticQuestionOptionLabel(opt.label));
          let item: PendingQuestionItem = {
            id: "q1",
            question: parsed.question,
            header: parsed.header,
            options: screenOptionsToItems(parsed),
            multi: parsed.multiSelect,
          };
          let answerable = false;
          let transcriptToolUseId: string | null = null;
          let boundOptions: BoundClaudeQuestionOption[] = [];

          const walkable = parsed.multiSelect ? parsed.tickable : parsed.navigable;
          // Remote panes have no transcript to check against, so they get cards for a single-choice question only.
          if (!(isRemote && (parsed.multiQuestion || parsed.multiSelect))) {
            if (!isRemote) {
              const tx =
                prefetchedTx ??
                (await readPendingClaudeTranscriptQuestion({ paneId, ref: target.ref, cwd: ctx.cwd, host: ctx.host, signal }));
              if (
                tx.status === "unavailable" &&
                state.active !== null &&
                state.active.answerable &&
                state.active.key === parsed.key &&
                state.active.optionsKey === parsed.optionsKey &&
                state.active.truncated === parsed.truncated &&
                walkable
              ) {
                // A failed read is `unknown`: preserve the active answerable card when the visible screen is unchanged.
                const { outcomes, lost } = outcomesAfter(state, cursor);
                return { pending: [state.active.card], outcomes, cursor: state.seq, lost: lost || approvalLost };
              }
              if (tx.status === "found") {
                const matched = bindScreenToTranscriptQuestion(parsed, tx.pending);
                if (matched.matched) {
                  item = {
                    id: matched.questionId,
                    question: matched.question.question,
                    header: matched.question.header ?? parsed.header,
                    options: matched.question.options.map((o) => ({ label: o.label, ...(o.description ? { description: o.description } : {}) })),
                    multi: matched.question.multiSelect,
                  };
                  const candidateBound =
                    visibleReal.length === matched.question.options.length
                      ? matched.question.options.map((o, i) => ({
                          index: visibleReal[i]!.index,
                          fullLabel: o.label,
                          screenLabel: visibleReal[i]!.label,
                        }))
                      : [];
                  const allClean =
                    walkable &&
                    !parsed.truncated &&
                    (!matched.question.multiSelect || labelsJoinUnambiguously(candidateBound.map((opt) => opt.fullLabel))) &&
                    candidateBound.length >= 2 &&
                    candidateBound.every(
                      (opt) =>
                        !isSyntheticQuestionOptionLabel(opt.fullLabel) &&
                        !isSyntheticQuestionOptionLabel(opt.screenLabel) &&
                        !isOptionLabelTruncated(opt.fullLabel),
                    ) &&
                    new Set(candidateBound.map((opt) => norm(opt.fullLabel))).size === candidateBound.length;
                  if (allClean) {
                    answerable = true;
                    transcriptToolUseId = tx.pending.toolUseId;
                    boundOptions = candidateBound;
                  }
                }
              }
            } else if (
              walkable &&
              !parsed.truncated &&
              visibleReal.length >= 2 &&
              visibleReal.every((opt) => !isOptionLabelTruncated(opt.label)) &&
              new Set(visibleReal.map((opt) => norm(opt.label))).size === visibleReal.length
            ) {
              answerable = true;
              boundOptions = visibleReal.map((opt) => ({
                index: opt.index,
                fullLabel: opt.label,
                screenLabel: opt.label,
              }));
            }
          }

          let active = state.active;
          const sameActiveCard =
            active !== null &&
            active.key === parsed.key &&
            active.optionsKey === parsed.optionsKey &&
            active.truncated === parsed.truncated &&
            active.answerable === answerable &&
            active.transcriptToolUseId === transcriptToolUseId;
          if (!sameActiveCard) {
            const id = `tui-question:${++state.nextId}:${parsed.key.slice(0, 8)}`;
            const card: PendingQuestion = {
              id,
              kind: "question",
              toolName: "AskUserQuestion",
              questions: [item],
              capabilities: answerable ? ANSWERABLE_QUESTION_CAPABILITIES : READ_ONLY_QUESTION_CAPABILITIES,
              transport: "screen",
              ...(!answerable ? { description: buildQuestionDescription(parsed, ctx.capabilities?.terminalAttach === true) } : {}),
              ...(parsed.truncated ? { truncated: true, truncationReason: parsed.truncationReason } : {}),
              ...(active && active.key === parsed.key ? { supersedes: active.id } : {}),
              overviewSummary: QUESTION_OVERVIEW_SUMMARY,
              redactDecisionRow: true,
              createdAt: new Date().toISOString(),
            };
            active = {
              id,
              key: parsed.key,
              optionsKey: parsed.optionsKey,
              questionId: item.id,
              truncated: parsed.truncated,
              answerable,
              transcriptToolUseId,
              boundOptions,
              card,
            };
            state.active = active;
          }
          const { outcomes, lost } = outcomesAfter(state, cursor);
          return { pending: [active!.card], outcomes, cursor: state.seq, lost: lost || approvalLost };
        }

        // Question dialog just closed after a confirmed Paseo answer while `status` is still settling from `blocked`:
        // suppress blind approval fallback unless a recognised approval dialog is actually on screen.
        if (settling) {
          state.active = null;
          const nextApproval = screen !== null ? parseDialog(screen, "Claude Code", "claude") : null;
          if (!nextApproval || nextApproval.key === null) {
            const { outcomes, lost } = outcomesAfter(state, cursor);
            return { pending: [], outcomes, cursor: state.seq, lost };
          }
          clearResolvedSuppression(state);
        }
      }

      state.active = null;
      const snap = await approvalSupport.snapshotApprovals!(target, state.approvalCursor, signal, ctx);
      if (snap === "unsupported") return "unsupported";
      absorbApprovalOutcomes(state, snap.outcomes);
      state.approvalCursor = snap.cursor;
      state.hadApprovalActive = snap.pending.length > 0;
      const { outcomes, lost } = outcomesAfter(state, cursor);
      return { pending: snap.pending, outcomes, cursor: state.seq, lost: lost || snap.lost };
    },

    async resolveApproval(target, id, decision, signal, ctx): Promise<ResolveResult> {
      if (id.startsWith("tui-question:")) {
        if (!ctx?.pane) {
          return { type: "rejected", code: "unavailable", message: "Terminal observation is unavailable." };
        }
        const state = stateFor(target, ctx);
        const activeKey = state.active?.id === id ? state.active.key : null;
        const activeToolUseId = state.active?.id === id ? state.active.transcriptToolUseId : null;
        const result = await resolveClaudeQuestion(resolveConfig, state, target, id, decision, ctx, signal);
        if (result.type === "resolved" && activeKey !== null && state.lastResolvedKey === activeKey) {
          state.lastResolvedToolUseId = activeToolUseId;
          state.lastResolvedAt = now();
        }
        return result;
      }
      return approvalSupport.resolveApproval!(target, id, decision, signal, ctx);
    },
  };
}
