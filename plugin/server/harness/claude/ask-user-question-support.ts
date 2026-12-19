import { readOnlyQuestionNotice } from "../../approvals-questions.js";
import { createLogger } from "../../log.js";
import { createTuiApprovalSupport, type TuiApprovalOptions } from "../tui-approvals.js";
import { readVisibleScreen } from "../tui-approval-resolve.js";
import type {
  ApprovalContext, ApprovalSnapshot, ConfigTarget, DecisionRecord,
  HarnessAdapter, PendingQuestion, PendingQuestionItem, ResolveResult,
} from "../types.js";
import { parseClaudeQuestionDialog, type ParsedClaudeQuestionDialog } from "./ask-user-question-parse.js";
import { matchScreenWithTranscriptQuestion, readPendingClaudeTranscriptQuestion } from "./ask-user-question-transcript.js";

const MAX_TRACKED_SESSIONS = 64;
const approvalsLog = createLogger("approvals");
const QUESTION_OVERVIEW_SUMMARY = "Question awaiting answer";
const READ_ONLY_QUESTION_CAPABILITIES = {
  answerable: false, allowOther: false, allowEmpty: false, dismissLabel: null, dismissBehavior: "none",
} as const;

interface SessionQuestionState {
  nextId: number;
  active: { id: string; key: string; card: PendingQuestion } | null;
  hadApprovalActive: boolean;
  approvalCursor: number | null;
}

function buildQuestionDescription(parsed: ParsedClaudeQuestionDialog, canAttachTerminal: boolean): string {
  const hint = canAttachTerminal ? " (use Terminal from the chat input)" : "";
  if (parsed.truncated) return `Part of this question is cut off in the terminal. Answer in the terminal${hint}.`;
  if (parsed.multiQuestion) return `Multi-question prompts can only be answered in the terminal${hint}.`;
  if (parsed.multiSelect) return `Multi-select questions can only be answered in the terminal${hint}.`;
  return readOnlyQuestionNotice(canAttachTerminal);
}

function screenOptionsToItems(parsed: ParsedClaudeQuestionDialog): PendingQuestionItem["options"] {
  const real = parsed.options.filter((opt) => !opt.synthetic);
  return (real.length > 0 ? real : parsed.options).map((opt) => {
    const desc = opt.continuationLines.join(" ").trim();
    return { label: opt.label, ...(desc ? { description: desc } : {}) };
  });
}

/** Compose Claude Code TUI decision support: runs `AskUserQuestion` detection before tool approvals. */
export function createClaudeTuiDecisionSupport(
  options: Omit<TuiApprovalOptions, "label" | "harness">,
): Pick<HarnessAdapter, "snapshotApprovals" | "resolveApproval"> {
  const approvalSupport = createTuiApprovalSupport({ ...options, label: "Claude Code", harness: "claude" });
  const sessions = new Map<string, SessionQuestionState>();

  const stateFor = (target: ConfigTarget, ctx: ApprovalContext): SessionQuestionState => {
    const key = `${ctx.pane.terminalId}\0${target.instanceId}`;
    let state = sessions.get(key);
    if (!state) {
      if (sessions.size >= MAX_TRACKED_SESSIONS) {
        const oldest = sessions.keys().next().value;
        if (oldest !== undefined) sessions.delete(oldest);
      }
      state = { nextId: 0, active: null, hadApprovalActive: false, approvalCursor: null };
      sessions.set(key, state);
    }
    return state;
  };

  return {
    async snapshotApprovals(target, cursor, signal, ctx): Promise<ApprovalSnapshot | "unsupported"> {
      if (!ctx?.pane) return "unsupported";
      const state = stateFor(target, ctx);
      const paneId = ctx.pane.paneId();

      if (ctx.status === "blocked" && paneId) {
        const screen = await readVisibleScreen(ctx, paneId, signal).catch(() => null);
        if (screen === null && state.active) {
          // A failed read is `unknown`: preserve the active question card instead of clearing/falling through.
          return { pending: [state.active.card], outcomes: [], cursor: state.approvalCursor ?? 0, lost: false };
        }
        const parsed = screen !== null ? parseClaudeQuestionDialog(screen) : null;
        if (parsed) {
          let outcomes: DecisionRecord[] = [];
          let nextCursor = state.approvalCursor ?? 0;
          let lost = false;
          if (state.hadApprovalActive && approvalSupport.snapshotApprovals) {
            const reset = await approvalSupport.snapshotApprovals(target, cursor, signal, { ...ctx, status: "working" });
            if (reset !== "unsupported") { outcomes = reset.outcomes; nextCursor = reset.cursor; lost = reset.lost; state.approvalCursor = reset.cursor; }
            state.hadApprovalActive = false;
          }

          let item: PendingQuestionItem = { id: "q1", question: parsed.question, header: parsed.header, options: screenOptionsToItems(parsed), multi: parsed.multiSelect };
          if (!parsed.multiQuestion && !parsed.multiSelect && !parsed.isSubmitTab) {
            const tx = await readPendingClaudeTranscriptQuestion({ paneId, ref: target.ref, cwd: ctx.cwd, host: ctx.host, signal });
            if (tx.status === "found") {
              const matched = matchScreenWithTranscriptQuestion(parsed, tx.pending);
              if (matched.matched) {
                item = {
                  id: tx.pending.toolUseId, question: matched.question.question, header: matched.question.header ?? parsed.header,
                  options: matched.question.options.map((o) => ({ label: o.label, ...(o.description ? { description: o.description } : {}) })), multi: false,
                };
              }
            }
          }

          let active = state.active;
          if (!active || active.key !== parsed.key) {
            const id = `tui-question:${++state.nextId}:${parsed.key.slice(0, 8)}`;
            const card: PendingQuestion = {
              id, kind: "question", toolName: "AskUserQuestion", questions: [item],
              capabilities: READ_ONLY_QUESTION_CAPABILITIES, transport: "screen",
              description: buildQuestionDescription(parsed, ctx.capabilities?.terminalAttach === true),
              ...(parsed.truncated ? { truncated: true, truncationReason: parsed.truncationReason } : {}),
              ...(active ? { supersedes: active.id } : {}),
              overviewSummary: QUESTION_OVERVIEW_SUMMARY, redactDecisionRow: true, createdAt: new Date().toISOString(),
            };
            active = { id, key: parsed.key, card };
            state.active = active;
          }
          return { pending: [active.card], outcomes, cursor: nextCursor, lost };
        }
      }

      state.active = null;
      const snap = await approvalSupport.snapshotApprovals!(target, cursor, signal, ctx);
      if (snap !== "unsupported") { state.approvalCursor = snap.cursor; state.hadApprovalActive = snap.pending.length > 0; }
      return snap;
    },

    async resolveApproval(target, id, decision, signal, ctx): Promise<ResolveResult> {
      if (id.startsWith("tui-question:")) {
        approvalsLog.warn("decision_refused", {
          paneId: ctx?.pane.paneId() ?? ctx?.pane.terminalId ?? "unknown", adapter: "claude",
          channel: "screen", requestId: id, action: decision.type, code: "question_read_only",
        });
        return { type: "rejected", code: "question_read_only", message: readOnlyQuestionNotice(ctx?.capabilities?.terminalAttach === true), stillPending: true };
      }
      return approvalSupport.resolveApproval!(target, id, decision, signal, ctx);
    },
  };
}
