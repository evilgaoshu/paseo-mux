import { createHash } from "node:crypto";
import { AgentInfoSchema, PaneProcessInfoResultSchema, PaneReadResultSchema } from "../herdr/schema.js";
import type {
  ApprovalContext,
  ApprovalSnapshot,
  ConfigTarget,
  Decision,
  DecisionRecord,
  HarnessAdapter,
  PendingApproval,
  ResolveResult,
} from "./types.js";

const MAX_DIALOG_LINES = 15;
const MAX_DIALOG_CHARS = 1200;
const MAX_TRACKED_SESSIONS = 64;
const MAX_RETAINED_OUTCOMES = 32;
const BOX_BORDER_RE = /^[\s─━═\-_=│┃┌┐└┘├┤┬┴┼╭╮╰╯·•]+$/;
const PROMPT_TITLE_RE = /(?:do you want to [^?\n]+\?|allow [^?\n]+\?|requesting permission[^\n]*|(?:do you )?trust [^?\n]+\?)/i;

export interface TuiApprovalOptions {
  /** Human-readable harness label shown as the permission card's tool name/title prefix. */
  readonly label: string;
  /** Key(s) sent via `pane.send_keys` when the user clicks Allow. Defaults to `["enter"]`. */
  readonly approveKeys?: readonly string[];
  /** Key(s) sent via `pane.send_keys` when the user clicks Deny. Defaults to `["esc"]`. */
  readonly denyKeys?: readonly string[];
}

interface ActiveTuiApproval {
  fingerprint: string;
  pending: PendingApproval;
}

interface SessionApprovalState {
  nextId: number;
  seq: number;
  active: ActiveTuiApproval | null;
  lastResolvedFingerprint: string | null;
  lastResolvedTitle: string | null;
  outcomes: DecisionRecord[];
}

function extractDialog(screenText: string, label: string): { title: string; preview: string; fingerprint: string } {
  const meaningful = screenText
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0 && !BOX_BORDER_RE.test(line));
  const tail = meaningful.slice(-MAX_DIALOG_LINES);
  let preview = tail.join("\n").trim();
  if (preview.length > MAX_DIALOG_CHARS) {
    preview = preview.slice(-MAX_DIALOG_CHARS).trimStart();
  }
  const titleMatch = preview.match(PROMPT_TITLE_RE);
  const title = titleMatch ? `${label}: ${titleMatch[0].trim().slice(0, 100)}` : `${label} needs approval`;
  const fingerprint = createHash("sha256")
    .update(preview || label)
    .digest("hex")
    .slice(0, 16);
  return { title, preview, fingerprint };
}

function parseAgentInfo(raw: unknown) {
  if (!raw || typeof raw !== "object") return null;
  const candidate = (raw as { agent?: unknown }).agent;
  const parsed = AgentInfoSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/**
 * Shared backend-driven TUI approval bridge for harnesses that display an interactive confirmation
 * prompt in the terminal (defaulting to Allow = Enter, Deny = Esc). Strictly re-verifies live
 * `agent_status === "blocked"` and foreground PID match before sending any key.
 */
export function createTuiApprovalSupport(
  options: TuiApprovalOptions,
): Pick<HarnessAdapter, "snapshotApprovals" | "resolveApproval"> {
  const approveKeys = [...(options.approveKeys ?? ["enter"])];
  const denyKeys = [...(options.denyKeys ?? ["esc"])];
  const sessions = new Map<string, SessionApprovalState>();

  const fallbackTitle = `${options.label} needs approval`;
  const isSpecificTitle = (title: string): boolean => title !== fallbackTitle;

  const stateFor = (target: ConfigTarget, ctx: ApprovalContext): SessionApprovalState => {
    const key = `${ctx.pane.terminalId}\0${target.instanceId}`;
    let state = sessions.get(key);
    if (!state) {
      if (sessions.size >= MAX_TRACKED_SESSIONS) {
        const oldest = sessions.keys().next().value;
        if (oldest !== undefined) sessions.delete(oldest);
      }
      state = { nextId: 0, seq: 0, active: null, lastResolvedFingerprint: null, lastResolvedTitle: null, outcomes: [] };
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
      if (ctx.status !== "blocked") {
        state.active = null;
        state.lastResolvedFingerprint = null;
        state.lastResolvedTitle = null;
        return { pending: [], outcomes: outcomesAfter(state, cursor), cursor: state.seq, lost: false };
      }
      const paneId = ctx.pane.paneId();
      if (!paneId) {
        return { pending: [], outcomes: outcomesAfter(state, cursor), cursor: state.seq, lost: false };
      }
      let screenText = "";
      try {
        const raw = await ctx.pane.request(
          "pane.read",
          { pane_id: paneId, source: "visible", strip_ansi: true },
          { signal },
        );
        const parsed = PaneReadResultSchema.safeParse(raw);
        if (parsed.success) screenText = parsed.data.read.text;
      } catch {
        // Screen preview is best-effort; still show a card while the pane is genuinely blocked.
      }
      const { title, preview, fingerprint } = extractDialog(screenText, options.label);
      if (
        state.lastResolvedFingerprint === fingerprint ||
        (state.lastResolvedTitle !== null && isSpecificTitle(title) && state.lastResolvedTitle === title)
      ) {
        return { pending: [], outcomes: outcomesAfter(state, cursor), cursor: state.seq, lost: false };
      }
      if (state.active) {
        const prevTitle = state.active.pending.title ?? fallbackTitle;
        const distinctSpecificDialog =
          isSpecificTitle(prevTitle) && isSpecificTitle(title) && prevTitle !== title;
        if (!distinctSpecificDialog) {
          // Same blocked dialog episode (spinner / status bar / initial frame redraw):
          // preserve `pending.id` so ApprovalController never withdraws and duplicates cards.
          state.active = {
            fingerprint,
            pending: {
              ...state.active.pending,
              title: isSpecificTitle(title) ? title : prevTitle,
              ...(preview ? { reason: preview } : {}),
            },
          };
          return {
            pending: [state.active.pending],
            outcomes: outcomesAfter(state, cursor),
            cursor: state.seq,
            lost: false,
          };
        }
      }
      state.active = {
        fingerprint,
        pending: {
          id: `tui-approval:${++state.nextId}:${fingerprint.slice(0, 8)}`,
          kind: "tool",
          toolName: options.label,
          title,
          ...(preview ? { reason: preview } : {}),
          createdAt: new Date().toISOString(),
        },
      };
      return {
        pending: [state.active.pending],
        outcomes: outcomesAfter(state, cursor),
        cursor: state.seq,
        lost: false,
      };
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
      const state = stateFor(target, ctx);
      if (!state.active || state.active.pending.id !== id) {
        return { type: "rejected", code: "not_pending", message: "This approval request is no longer active." };
      }
      if (decision.type !== "allow" && decision.type !== "deny") {
        return { type: "rejected", code: "invalid_decision", message: "Only Allow and Deny are supported for terminal approvals." };
      }
      const paneId = ctx.pane.paneId();
      if (!paneId) {
        return { type: "rejected", code: "unavailable", message: "The terminal pane is no longer available." };
      }

      // Live pre-write safety check #1: confirm the agent is STILL blocked before sending any key.
      let liveAgent;
      try {
        liveAgent = parseAgentInfo(await ctx.pane.request("agent.get", { target: paneId }, { signal }));
      } catch (error) {
        return {
          type: "rejected",
          code: "unavailable",
          message: `Could not verify live terminal status before sending key: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      if (!liveAgent) {
        return { type: "rejected", code: "unavailable", message: "Could not verify live agent status before sending key." };
      }
      if (liveAgent.agent_status !== "blocked") {
        state.active = null;
        return {
          type: "rejected",
          code: "already_resolved",
          message: "The agent is no longer waiting for approval.",
        };
      }

      // Live pre-write safety check #2: confirm the foreground process group PID still matches `target.pid`.
      let procInfo;
      try {
        procInfo = PaneProcessInfoResultSchema.parse(
          await ctx.pane.request("pane.process_info", { pane_id: paneId }, { signal }),
        ).process_info;
      } catch (error) {
        return {
          type: "rejected",
          code: "unavailable",
          message: `Could not verify terminal process identity: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      if (procInfo.foreground_process_group_id !== target.pid) {
        state.active = null;
        return {
          type: "rejected",
          code: "identity_mismatch",
          message: "The foreground process in the terminal changed.",
        };
      }

      const keys = decision.type === "allow" ? approveKeys : denyKeys;
      try {
        await ctx.pane.request("pane.send_keys", { pane_id: paneId, keys }, { signal });
      } catch (error) {
        return {
          type: "uncertain",
          message: error instanceof Error ? error.message : String(error),
        };
      }

      const outcome: DecisionRecord = {
        seq: ++state.seq,
        id,
        kind: "tool",
        outcome: decision.type === "allow" ? "approved" : "denied",
        source: "paseo",
        at: new Date().toISOString(),
      };
      state.outcomes.push(outcome);
      if (state.outcomes.length > MAX_RETAINED_OUTCOMES) {
        state.outcomes.splice(0, state.outcomes.length - MAX_RETAINED_OUTCOMES);
      }
      state.lastResolvedFingerprint = state.active.fingerprint;
      state.lastResolvedTitle = state.active.pending.title ?? null;
      state.active = null;
      return { type: "resolved", outcome };
    },
  };
}
