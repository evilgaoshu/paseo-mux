import type {
  ProviderPermissionRequest,
  ProviderPermissionResponse,
  ProviderSessionConfig,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
import type {
  ApprovalAllowScope, ApprovalContext, ConfigTarget, Decision, DecisionOutcome, DecisionRecord, DecisionSource,
  HarnessAdapter, PendingApproval, PendingDecision, QuestionAnswer, ResolveResult,
} from "./harness/types.js";
import type { MuxHarnessSession } from "./session.js";
import { sleep as defaultSleep } from "./backend/async.js";
import { MAX_DECISIONS } from "./binding.js";
import {
  DECISION_PLUGIN_ID,
  DECISION_ROW_KIND,
  DECISION_ROW_VERSION,
  type ApprovalOptionDescriptor,
  type ApprovalOptionScope,
  type DecisionRowData,
} from "../shared/decision.js";
import type { OverviewPendingDecision } from "../shared/rpc.js";
import { OVERVIEW_SUMMARY_MAX_CHARS, cleanIso, cleanSummaryText, firstMeaningfulLine } from "./activity.js";

/** Approvals need both halves of the adapter contract. */
export function supportsApprovals(adapter: HarnessAdapter): boolean {
  return typeof adapter.snapshotApprovals === "function" && typeof adapter.resolveApproval === "function";
}

const BURST_DELAYS_MS = [250, 500];
const STEADY_DELAY_MS = 1000;
/** After an uncertain write the harness is polled this many times before the card is shown again. */
const UNCERTAIN_POLLS = 2;
const MAX_DESCRIPTION_CHARS = 2048;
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

/** Unique, non-empty Paseo header per question; Paseo keys answers by header. */
export function uniqueHeaders(questions: ReadonlyArray<{ question: string; header?: string }>): string[] {
  const used = new Set<string>();
  return questions.map((item) => {
    const base = item.header?.trim() || item.question.trim().slice(0, 40) || "Question";
    let header = base;
    for (let n = 2; used.has(header); n++) header = `${base} (${n})`;
    used.add(header);
    return header;
  });
}

/** `"A, B, custom"` -> labels merged greedily (a label may contain ", ") plus leftover custom text. */
export function parseAnswer(raw: string, labels: readonly string[], multi: boolean): { selected: string[]; custom: string | undefined } {
  const text = raw.trim();
  if (labels.includes(text)) return { selected: [text], custom: undefined };
  if (!multi) return { selected: [], custom: text || undefined };
  const tokens = text === "" ? [] : text.split(", ");
  const selected: string[] = [];
  const leftover: string[] = [];
  for (let i = 0; i < tokens.length;) {
    let matched = -1;
    for (let j = tokens.length - 1; j >= i; j--) {
      if (labels.includes(tokens.slice(i, j + 1).join(", "))) { matched = j; break; }
    }
    if (matched >= 0) { selected.push(tokens.slice(i, matched + 1).join(", ")); i = matched + 1; }
    else { leftover.push(tokens[i]); i++; }
  }
  return { selected, custom: leftover.length ? leftover.join(", ") : undefined };
}

function optionScopeBadge(opt: ApprovalOptionDescriptor): string {
  if (opt.workspaceTrust) return "Trust folder · persistent";
  switch (opt.scope) {
    case "once": return "Allow once";
    case "session": return "Session · terminal only";
    case "persistent": return "Persistent · terminal only";
    case "deny": return "Deny";
    case null: return "Read-only · terminal only";
  }
}

/** Per-option label cap in the card's option list; the full dialog (with the command) is in the preview above it. */
const MAX_OPTION_LABEL_CHARS = 80;
/** Cap for the whole option list, so it can never crowd the dialog preview (≤ 1200 chars) out of the description. */
const MAX_OPTIONS_BLOCK_CHARS = 640;
const DESCRIPTION_SEPARATOR = "\n\n";

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

/** Keeps both ends: a dialog preview has the command above the question and the options below it. */
function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 3) return text.slice(0, maxChars);
  const keep = maxChars - 3; // "\n…\n"
  const head = Math.ceil(keep / 2);
  return `${text.slice(0, head)}\n…\n${text.slice(text.length - (keep - head))}`;
}

const TRUNCATED_DESCRIPTION_NOTE = "Preview truncated — inspect the full request in the terminal.";

/** Formats the complete desktop TUI option list and scope labels as read-only context for mobile approval cards. */
export function formatApprovalOptions(
  options: readonly ApprovalOptionDescriptor[],
  allowScope?: ApprovalAllowScope,
): string {
  if (options.length === 0) return "";
  const highlighted = options.filter((opt) => opt.highlighted);
  const workspaceTrustOptions = options.filter((opt) => opt.workspaceTrust === true && opt.scope === "persistent" && !opt.readOnly);
  const confirmable =
    highlighted.length === 1 &&
    (highlighted[0].scope === "once" ||
      highlighted[0].workspaceTrust === true ||
      (highlighted[0].scope === "deny" && workspaceTrustOptions.length === 1));
  const header = "Options on terminal (read-only):";
  const hint =
    allowScope === "none" || confirmable
      ? ""
      : allowScope === "trust"
        ? 'Select other options in the terminal; "Trust folder" only confirms a workspace-trust option.'
        : 'Select non-once options in the terminal; mobile Allow only confirms a highlighted "Allow once" option.';
  const lines = [header];
  let used = header.length + (hint ? hint.length + 1 : 0);
  for (let i = 0; i < options.length; i++) {
    const opt = options[i];
    const line = `${opt.highlighted ? "▸" : " "} ${opt.index}. ${truncateText(opt.label, MAX_OPTION_LABEL_CHARS)} [${optionScopeBadge(opt)}]`;
    const more = `  … ${options.length - i} more option(s) in the terminal`;
    const reserve = i < options.length - 1 ? more.length + 1 : 0;
    if (used + line.length + 1 + reserve > MAX_OPTIONS_BLOCK_CHARS) {
      lines.push(more);
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  if (hint) lines.push(hint);
  return lines.join("\n");
}

function serializeArgs(args: unknown): string {
  if (args === undefined) return "";
  try { return typeof args === "string" ? args : JSON.stringify(args, null, 2) ?? ""; } catch { return ""; }
}

function effectiveApprovalAllowScope(entry: PendingApproval): ApprovalAllowScope | undefined {
  return entry.truncated ? "none" : entry.allowScope;
}

function toolDescriptionPreface(
  allowScope: ApprovalAllowScope | undefined,
  canAttachTerminal: boolean,
  truncated?: boolean,
  truncationReason?: PendingApproval["truncationReason"],
): string {
  if (truncated) {
    const attachHint = canAttachTerminal ? " (use Terminal from the chat input)" : "";
    return truncationReason === "card_truncated"
      ? `Truncated preview: part of this request was shortened to fit this card. Inspect and decide in the terminal${attachHint}, or tap Deny below.`
      : `Incomplete dialog: part of this request is cut off in the terminal. Inspect and decide in the terminal${attachHint}, or tap Deny below.`;
  }
  if (allowScope === "trust") {
    return "This choice is saved for this folder and is not a one-time approval.";
  }
  if (allowScope === "none") {
    return canAttachTerminal
      ? "Answer this prompt in the terminal (use Terminal from the chat input), or tap Deny below."
      : "Answer this prompt in the terminal, or tap Deny below.";
  }
  return "";
}

function toolActions(allowScope: ApprovalAllowScope | undefined): NonNullable<ProviderPermissionRequest["actions"]> {
  const deny = { id: "deny", label: "Deny", behavior: "deny" as const, variant: "danger" as const };
  switch (allowScope) {
    case "once":
      return [{ id: "allow", label: "Allow once", behavior: "allow", variant: "primary" }, deny];
    case "trust":
      return [{ id: "allow", label: "Trust folder", behavior: "allow", variant: "primary" }, deny];
    case "none":
      return [deny];
    default:
      return [{ id: "allow", label: "Allow", behavior: "allow", variant: "primary" }, deny];
  }
}

/**
 * Card description: any scope/truncation preface first (never truncated or dropped), then the dialog preview
 * (it holds the question and the command being approved), then the bounded option list, then arguments with
 * whatever room is left, plus a truncation note whenever this formatter had to shorten or omit content.
 */
function buildToolDescription(entry: PendingApproval, options: { canAttachTerminal: boolean }): string {
  const allowScope = effectiveApprovalAllowScope(entry);
  const preface = toolDescriptionPreface(allowScope, options.canAttachTerminal, entry.truncated, entry.truncationReason);
  const optionsBlock = entry.options?.length ? formatApprovalOptions(entry.options, allowScope) : "";
  const argsAlreadyTruncated = isPlainObject(entry.args) && entry.args.truncated === true;
  const rawArgs = argsAlreadyTruncated ? "" : serializeArgs(entry.args);
  const parts: string[] = preface ? [preface] : [];
  const remainingFrom = (current: readonly string[], reserve = 0): number => {
    const used = current.length === 0 ? 0 : current.join(DESCRIPTION_SEPARATOR).length + DESCRIPTION_SEPARATOR.length;
    return MAX_DESCRIPTION_CHARS - used - reserve;
  };
  if (!optionsBlock) {
    const baseReasonBudget = remainingFrom(parts);
    const willTruncateReason = Boolean(entry.reason && entry.reason.length > baseReasonBudget);
    const provisional = [...parts];
    if (entry.reason && baseReasonBudget > 1) {
      provisional.push(truncateMiddle(entry.reason, baseReasonBudget));
    }
    const provisionalArgsBudget = remainingFrom(provisional);
    const willTruncateOrDropArgs = Boolean(rawArgs && (provisionalArgsBudget <= 1 || rawArgs.length > provisionalArgsBudget));
    const needsTruncatedNote = !entry.truncated && (willTruncateReason || argsAlreadyTruncated || willTruncateOrDropArgs);
    const noteReserve = needsTruncatedNote ? TRUNCATED_DESCRIPTION_NOTE.length + DESCRIPTION_SEPARATOR.length : 0;
    if (entry.reason) {
      const budget = remainingFrom(parts, noteReserve);
      if (budget > 1) parts.push(truncateMiddle(entry.reason, budget));
    }
    if (rawArgs) {
      const budget = remainingFrom(parts, noteReserve);
      if (budget > 1) parts.push(truncateText(rawArgs, budget));
    }
    if (needsTruncatedNote) parts.push(TRUNCATED_DESCRIPTION_NOTE);
    return parts.join(DESCRIPTION_SEPARATOR);
  }
  const optionsReserve = optionsBlock.length + DESCRIPTION_SEPARATOR.length;
  const baseReasonBudget = remainingFrom(parts, optionsReserve);
  const willTruncateReason = Boolean(entry.reason && entry.reason.length > baseReasonBudget);
  const provisional = [...parts];
  if (entry.reason && baseReasonBudget > 1) {
    provisional.push(truncateMiddle(entry.reason, baseReasonBudget));
  }
  provisional.push(optionsBlock);
  const provisionalArgsBudget = remainingFrom(provisional);
  const willTruncateOrDropArgs = Boolean(rawArgs && (provisionalArgsBudget <= 1 || rawArgs.length > provisionalArgsBudget));
  const needsTruncatedNote = !entry.truncated && (willTruncateReason || argsAlreadyTruncated || willTruncateOrDropArgs);
  const noteReserve = needsTruncatedNote ? TRUNCATED_DESCRIPTION_NOTE.length + DESCRIPTION_SEPARATOR.length : 0;
  const reasonBudget = remainingFrom(parts, optionsReserve + noteReserve);
  if (entry.reason && reasonBudget > 1) {
    parts.push(truncateMiddle(entry.reason, reasonBudget));
  }
  parts.push(optionsBlock);
  const argsBudget = remainingFrom(parts, noteReserve);
  if (rawArgs && argsBudget > 1) parts.push(truncateText(rawArgs, argsBudget));
  if (needsTruncatedNote) parts.push(TRUNCATED_DESCRIPTION_NOTE);
  return parts.join(DESCRIPTION_SEPARATOR);
}
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

const DETAIL_BODY_KEYS = ["command", "filePath", "path", "pattern", "query", "text"] as const;
const ARGS_BODY_KEYS = ["command", "cmd", "file_path", "filePath", "path", "url", "query", "pattern", "prompt", "description"] as const;

/**
 * Produce a display-only single-line overview summary for an active pending approval or question.
 * Never serialises full tool arguments; returns `null` when no safe summary or timestamp can be formed.
 */
export function summarizePendingDecision(decision: PendingDecision): OverviewPendingDecision | null {
  const observedAt = cleanIso(decision.createdAt);
  if (!observedAt) return null;

  if (decision.kind === "question") {
    const first = decision.questions[0];
    const summary =
      firstMeaningfulLine(first?.question) ??
      firstMeaningfulLine(first?.header) ??
      cleanSummaryText(decision.toolName);
    return summary ? { kind: "question", summary, observedAt } : null;
  }

  const tool = cleanSummaryText(decision.toolName, 40);
  let label: string | null = null;
  let body: string | null = null;

  // When an approval card carries an explicit screen-only overview source (e.g. when the card
  // detail/reason was enriched from a local hook payload), NEVER read the enriched `detail`,
  // `reason`, or `args` into overview summaries.
  const hasOverviewSource = decision.overviewSummarySource !== undefined;
  const summaryDetail = hasOverviewSource ? (decision.overviewSummarySource?.detail ?? undefined) : decision.detail;
  const summaryReason = hasOverviewSource ? (decision.overviewSummarySource?.reason ?? undefined) : decision.reason;
  const summaryArgs = hasOverviewSource ? undefined : decision.args;

  if (summaryDetail) {
    if (summaryDetail.type === "shell") {
      body = firstMeaningfulLine(summaryDetail.command);
    } else if (summaryDetail.type === "plain_text") {
      body = firstMeaningfulLine(summaryDetail.text);
      const detailLabel = cleanSummaryText(summaryDetail.label, 40);
      if (detailLabel && !/^approval details(?:\s*\((?:incomplete|truncated)\))?$/i.test(detailLabel)) {
        label = detailLabel;
      }
    } else {
      const detailObj = summaryDetail as Record<string, unknown>;
      for (const key of DETAIL_BODY_KEYS) {
        const candidate = firstMeaningfulLine(detailObj[key]);
        if (candidate) {
          body = candidate;
          break;
        }
      }
    }
  }

  if (!body && summaryArgs !== undefined) {
    if (isPlainObject(summaryArgs) && summaryArgs.truncated !== true) {
      for (const key of ARGS_BODY_KEYS) {
        const value = summaryArgs[key];
        if (typeof value === "string") {
          const candidate = firstMeaningfulLine(value);
          if (candidate) {
            body = candidate;
            break;
          }
        }
      }
    } else if (typeof summaryArgs === "string") {
      body = firstMeaningfulLine(summaryArgs);
    }
  }

  if (!body) {
    body = firstMeaningfulLine(summaryReason) ?? firstMeaningfulLine(decision.title);
  }

  const basePrefix = label ?? tool;
  const truncationTag = decision.truncated
    ? decision.truncationReason === "card_truncated"
      ? "truncated"
      : "incomplete"
    : null;
  const prefix =
    basePrefix && truncationTag && !/\((?:incomplete|truncated)\)$/i.test(basePrefix)
      ? `${basePrefix} (${truncationTag})`
      : basePrefix;
  let rawSummary: string | null;
  if (prefix && body) {
    const bodyLower = body.toLowerCase();
    const prefixLower = prefix.toLowerCase();
    rawSummary = bodyLower === prefixLower || bodyLower.startsWith(`${prefixLower}:`) ? body : `${prefix}: ${body}`;
  } else {
    rawSummary = body ?? prefix;
  }

  const summary = cleanSummaryText(rawSummary, OVERVIEW_SUMMARY_MAX_CHARS);
  return summary ? { kind: "approval", summary, observedAt } : null;
}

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
    return {
      pane: this.session.observation,
      status: this.session.state.status,
      ...(this.session.deps.host ? { host: this.session.deps.host } : {}),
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
    for (const stored of this.decisions) this.emitRow(stored.id, stored.data);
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

  /** The harness can no longer be trusted (frozen, closed, replaced): take every card down. */
  withdrawAll(reason: string): void {
    if (this.closed) return;
    for (const card of [...this.cards.values()]) {
      if (card.state === "open") void this.withdraw(card, `Card withdrawn: ${reason}; decide in the terminal`, `Card withdrawn: ${reason}; decide in the terminal`);
    }
  }

  close(): void {
    const wasClosed = this.closed;
    this.closed = true;
    this.cards.clear();
    this.confirmingNoticeActive = false;
    if (!wasClosed) this.notifyChange();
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
      if (card.native.kind === "tool" && card.native.supersedes === id) return true;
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
        while (this.enabled !== "off" && (this.wasBlocked || this.hasOpenCards())) {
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
    if (this.wasBlocked || this.hasOpenCards()) this.startLoop({ skipImmediate: true });
  }

  private async apply(pending: PendingDecision[], outcomes: DecisionRecord[], cursor: number): Promise<void> {
    this.cursor = cursor;
    for (const record of [...outcomes].sort((a, b) => a.seq - b.seq)) await this.observeOutcome(record);
    const pendingIds = new Set(pending.map((entry) => entry.id));
    const supersededIds = new Set<string>();
    for (const entry of pending) {
      if (entry.kind === "tool" && entry.supersedes) supersededIds.add(entry.supersedes);
    }
    for (const entry of pending) {
      const card = this.cards.get(entry.id);
      if (card) {
        if (card.state === "open" && !card.visible && card.hold > 0 && --card.hold === 0) {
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

  private async observeOutcome(record: DecisionRecord): Promise<void> {
    const card = this.cards.get(record.id);
    if (!card || card.state === "resolved" || card.state === "withdrawn") return;
    if (card.state === "resolving") { card.outcomeSeen = record; return; }
    if (record.source === "paseo") await this.settleOwn(card, record);
    else await this.external(card, record);
  }

  // ---- cards ---------------------------------------------------------------------------------------------------

  private requestOf(entry: PendingDecision): { request: ProviderPermissionRequest; headers: string[] } {
    if (entry.kind === "tool") return { request: this.toolRequest(entry), headers: [] };
    const headers = uniqueHeaders(entry.questions);
    const request: ProviderPermissionRequest = {
      id: entry.id, name: entry.toolName, kind: "question",
      title: entry.questions[0]?.question ?? "Question",
      input: { questions: entry.questions.map((item, index) => ({
        question: item.question, header: headers[index],
        options: item.options.map((option) => ({ label: option.label, ...(option.description ? { description: option.description } : {}) })),
        multiSelect: item.multi, allowOther: true, allowEmpty: item.multi, dismissLabel: "Chat instead",
      })) },
      metadata: { mux: { kind: "question", questionIds: entry.questions.map((item) => item.id), headers } },
    };
    return { request, headers };
  }

  private toolRequest(entry: PendingApproval): ProviderPermissionRequest {
    const allowScope = effectiveApprovalAllowScope(entry);
    const description = buildToolDescription(entry, { canAttachTerminal: this.canAttachTerminal() });
    const input = isPlainObject(entry.args) && entry.args.truncated !== true ? (entry.args as ProviderPermissionRequest["input"]) : undefined;
    const detail: ProviderToolCallDetail | undefined =
      entry.detail ??
      (!input && entry.reason
        ? { type: "plain_text", label: entry.toolName, text: truncateText(entry.reason, 400) }
        : undefined);
    const options = entry.options?.length
      ? entry.options.map((opt) => ({
        index: opt.index,
        label: opt.label,
        scope: opt.scope,
        highlighted: opt.highlighted,
        readOnly: opt.readOnly,
        ...(opt.workspaceTrust ? { workspaceTrust: true } : {}),
      }))
      : undefined;
    return {
      id: entry.id, name: entry.toolName, kind: "tool", title: entry.title || `Allow tool: ${entry.toolName}`,
      ...(description ? { description } : {}),
      ...(input ? { input } : {}),
      ...(detail ? { detail } : {}),
      actions: toolActions(allowScope),
      metadata: {
        mux: {
          kind: "tool",
          ...(entry.approvalMode ? { approvalMode: entry.approvalMode } : {}),
          ...(allowScope ? { allowScope } : {}),
          ...(options ? { options } : {}),
          ...(entry.truncated
            ? {
                truncated: true,
                ...(entry.truncationReason ? { truncationReason: entry.truncationReason } : {}),
              }
            : {}),
        },
      },
    };
  }

  private show(entry: PendingDecision): void {
    const { request, headers } = this.requestOf(entry);
    const card: Card = { id: entry.id, native: entry, request, headers, state: "open", visible: true, hold: 0, resolvedEmitted: false };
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

  private rowOf(
    card: Card,
    outcome: DecisionRowData["outcome"],
    source: DecisionSource,
    extra: {
      answer?: QuestionAnswer[];
      optionLabel?: string;
      optionScope?: ApprovalOptionScope;
      note?: string;
      at?: string;
    } = {},
  ): DecisionRowData {
    const native = card.native;
    const answers = extra.answer && native.kind === "question"
      ? extra.answer.flatMap((answer) => {
        const index = native.questions.findIndex((item) => item.id === answer.id);
        if (index < 0) return [];
        return [{ header: card.headers[index], selected: [...answer.selectedOptions], ...(answer.customInput ? { custom: answer.customInput } : {}) }];
      })
      : undefined;
    const optionLabel = extra.optionLabel?.trim();
    return {
      kind: native.kind, outcome, source,
      title: card.request.title ?? native.toolName,
      agentLabel: this.adapter.label,
      ...(answers?.length ? { answers } : {}),
      ...(optionLabel ? { optionLabel } : {}),
      ...(extra.optionScope !== undefined ? { optionScope: extra.optionScope } : {}),
      ...(extra.note ? { note: extra.note } : {}),
      at: extra.at ?? new Date().toISOString(),
    };
  }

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
    if (list.length > MAX_DECISIONS) list.splice(0, list.length - MAX_DECISIONS);
    this.emitRow(card.id, data);
    this.session.persist();
  }

  // ---- outcomes decided away from this Paseo click ----------------------------------------------------------------

  private responseFor(card: Card, record: DecisionRecord): ProviderPermissionResponse {
    const mux = { outcome: record.outcome, source: record.source };
    switch (record.outcome) {
      case "approved": return { behavior: "allow", selectedActionId: "allow" };
      case "denied": return { behavior: "deny", selectedActionId: "deny", message: "Denied in the terminal" };
      case "cancelled": return { behavior: "deny", message: "Cancelled in the terminal", interrupt: true };
      case "chat": return { behavior: "allow", updatedInput: { ...(card.request.input ?? {}), answers: {}, mux } };
      case "answered":
      case "timed_out": {
        const answers: Record<string, string> = {};
        const questions = card.native.kind === "question" ? card.native.questions : [];
        for (const answer of record.answer ?? []) {
          const index = questions.findIndex((item) => item.id === answer.id);
          if (index < 0) continue;
          const parts = [...answer.selectedOptions, ...(answer.customInput ? [answer.customInput] : [])];
          answers[card.headers[index]] = questions[index].multi ? parts.join(", ") : (answer.customInput ?? answer.selectedOptions.join(", "));
        }
        return { behavior: "allow", updatedInput: { ...(card.request.input ?? {}), answers, mux } };
      }
    }
  }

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
    this.record(card, this.rowOf(card, record.outcome as DecisionOutcome, record.source, {
      answer: record.answer,
      optionLabel: record.optionLabel,
      optionScope: record.optionScope,
      note: record.note,
      at: record.at,
    }));
    if (options.inHandler) { this.emitResolved(card.id, card); return; }
    await this.answerPaseo(card, this.responseFor(card, record));
  }

  /** Our own decision landed but its reply was lost (uncertain write): the card is gone from Paseo already. */
  private async settleOwn(card: Card, record: DecisionRecord): Promise<void> {
    if (card.state === "resolved" || card.state === "withdrawn") return;
    this.settleCard(card, "resolved");
    this.syncConfirmingNotice();
    this.record(card, this.rowOf(card, record.outcome, record.source, {
      answer: record.answer,
      optionLabel: record.optionLabel,
      optionScope: record.optionScope,
      note: record.note,
      at: record.at,
    }));
    this.emitResolved(card.id, card);
  }

  private async withdraw(card: Card, note: string, message: string, options: { inHandler?: boolean } = {}): Promise<void> {
    if (card.state === "resolved" || card.state === "withdrawn") return;
    const wasVisible = card.visible;
    const willAnswer = !(options.inHandler || !wasVisible);
    if (willAnswer) card.answering = true;
    this.settleCard(card, "withdrawn");
    this.syncConfirmingNotice();
    this.record(card, this.rowOf(card, "withdrawn", "system", { note }));
    if (!willAnswer) { this.emitResolved(card.id, card); return; }
    await this.answerPaseo(card, { behavior: "deny", message });
  }

  /**
   * Answer Paseo's own pending request with the true response; Paseo forwards it to `respond` below, which acknowledges
   * the already-decided id. Without a handle (or on failure) the bare resolution still clears the card.
   */
  private async answerPaseo(card: Card, response: ProviderPermissionResponse): Promise<void> {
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
      this.noticeOnce("decision-wire", "Paseo shows a generic outcome for a terminal decision",
        "The conversation lists what was decided, but Paseo's own record of this permission may say it was denied.");
    } finally {
      card.answering = false;
      this.pruneSettledCards();
    }
  }

  // ---- Paseo's decision -----------------------------------------------------------------------------------------

  private decisionOf(card: Card, response: ProviderPermissionResponse): Decision | { invalid: string } {
    const native = card.native;
    if (native.kind === "tool") {
      if (response.behavior === "allow") return { type: "allow" };
      const feedback = typeof response.message === "string" ? response.message.trim() : "";
      return feedback ? { type: "deny", feedback } : { type: "deny" };
    }
    if (response.behavior === "deny") return { type: "chat" };
    const raw = response.updatedInput?.answers;
    const given = isPlainObject(raw) ? raw : {};
    const answers: QuestionAnswer[] = [];
    for (let i = 0; i < native.questions.length; i++) {
      const item = native.questions[i];
      const value = given[card.headers[i]];
      if (typeof value !== "string") {
        if (!item.multi) return { invalid: `No answer was given for "${card.headers[i]}".` };
        answers.push({ id: item.id, selectedOptions: [] });
        continue;
      }
      const parsed = parseAnswer(value, item.options.map((option) => option.label), item.multi);
      if (!item.multi && !parsed.selected.length && !parsed.custom) return { invalid: `No answer was given for "${card.headers[i]}".` };
      answers.push({ id: item.id, selectedOptions: parsed.selected, ...(parsed.custom ? { customInput: parsed.custom } : {}) });
    }
    return { type: "answer", answers };
  }

  /** `session.permission` from Paseo: the user decided in Paseo (or Paseo is acknowledging a decision we made). */
  async respond(permissionId: string, response: ProviderPermissionResponse): Promise<void> {
    const card = this.cards.get(permissionId);
    if (card?.state !== "open") { this.emitResolved(permissionId, card); return; }
    const decision = this.decisionOf(card, response);
    if ("invalid" in decision) {
      this.notice("approval-answer-invalid", "warning", "That answer could not be used", `${decision.invalid} The question is shown again.`);
      this.reemit(card);
      return;
    }
    if (card.native.kind === "tool" && effectiveApprovalAllowScope(card.native) === "none" && decision.type === "allow") {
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
    const target = this.target();
    const resolve = this.adapter.resolveApproval;
    card.state = "resolving";
    card.hold = 0;
    this.syncConfirmingNotice();
    this.notifyChange();
    let result: ResolveResult;
    if (!target || !resolve) result = { type: "rejected", code: "unavailable", message: "The agent cannot be reached right now." };
    else {
      try { result = await resolve.call(this.adapter, target, permissionId, decision, this.session.signal, this.approvalContext()); }
      catch (error) { result = { type: "uncertain", message: messageOf(error) }; }
    }
    if (this.closed || this.session.isAborted) return;
    if (card.state !== "resolving") { this.emitResolved(permissionId, card); return; }
    const seen = card.outcomeSeen;
    if (result.type === "resolved") {
      this.settleCard(card, "resolved");
      this.record(card, this.rowOf(card, result.outcome.outcome, result.outcome.source, {
        answer: result.outcome.answer,
        optionLabel: result.outcome.optionLabel,
        optionScope: result.outcome.optionScope,
        note: result.outcome.note,
        at: result.outcome.at,
      }));
      this.emitResolved(permissionId, card);
    } else if (result.type === "rejected" && result.code === "already_resolved" && result.outcome) {
      await this.external(card, result.outcome, { inHandler: true });
      if (result.outcome.source !== "paseo") {
        this.noticeOnce("decision-wire", "Paseo shows a generic outcome for a terminal decision",
          "The conversation lists what was decided, but Paseo's own record of this permission may show your click.");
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
      const note = "Card withdrawn: this request is no longer waiting for approval";
      await this.withdraw(card, note, note, { inHandler: true });
      this.notice(
        "approval-no-longer-pending",
        "info",
        "No longer waiting for approval",
        result.message || "This request is no longer waiting for approval.",
      );
    } else if (result.type === "rejected" && IDENTITY_REFUSALS.has(result.code)) {
      const note = "Card withdrawn: the agent changed; decide in the terminal";
      await this.withdraw(card, note, note, { inHandler: true });
      this.notice("approval-agent-changed", "warning", "The agent changed", "The agent changed; decide in the terminal.");
      void this.session.live.reconcile();
    } else if (result.type === "rejected") {
      // Refused before anything was written: nothing happened, so the same card comes back.
      this.reemit(card);
      this.notice("approval-not-sent", "warning", "Your decision was not sent",
        `${result.message || "The agent refused it."}${PRE_WRITE_REFUSALS.has(result.code) ? "" : ` (${result.code})`}`);
    } else if (seen) {
      // The write was uncertain but a poll already saw how it ended.
      if (seen.source === "paseo") await this.settleOwn(card, seen);
      else await this.external(card, seen, { inHandler: true });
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
