import type {
  ProviderPermissionRequest,
  ProviderPermissionResponse,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
import type {
  ApprovalAllowScope,
  Decision,
  DecisionRecord,
  DecisionSource,
  PendingApproval,
  PendingDecision,
  QuestionAnswer,
} from "./harness/types.js";
import type {
  ApprovalOptionDescriptor,
  ApprovalOptionScope,
  ApprovalTransport,
  DecisionConfirmation,
  DecisionRowData,
} from "../shared/decision.js";

const MAX_DESCRIPTION_CHARS = 2048;
/** Per-option label cap in the card's option list; the full dialog (with the command) is in the preview above it. */
const MAX_OPTION_LABEL_CHARS = 80;
/** Cap for the whole option list, so it can never crowd the dialog preview (≤ 1200 chars) out of the description. */
const MAX_OPTIONS_BLOCK_CHARS = 640;
const DESCRIPTION_SEPARATOR = "\n\n";
const TRUNCATED_DESCRIPTION_NOTE = "Preview truncated — inspect the full request in the terminal.";

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export interface DecisionCardView {
  native: PendingDecision;
  request: ProviderPermissionRequest;
  /** Question cards: the unique Paseo header of each question, same order as `native.questions`. */
  headers: string[];
}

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

export function effectiveApprovalAllowScope(entry: PendingApproval): ApprovalAllowScope | undefined {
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

function transportDescriptionPreface(
  entry: PendingApproval,
  allowScope: ApprovalAllowScope | undefined,
): string {
  if (entry.transport === "hook") {
    const waitSeconds =
      typeof entry.waitMs === "number" && Number.isFinite(entry.waitMs) && entry.waitMs > 0
        ? Math.max(1, Math.round(entry.waitMs / 1000))
        : null;
    const waitSuffix = waitSeconds !== null ? ` in ${waitSeconds}s` : "";
    const scopePart = !entry.truncated && allowScope === "once" ? " · one-time allow only" : "";
    return entry.subagent === true
      ? `Via hook (subagent)${scopePart} · falls back to terminal${waitSuffix}.`
      : `Via hook${scopePart} · falls back to terminal${waitSuffix} (or decide in the terminal).`;
  }
  if (entry.transport === "screen") {
    if (!entry.truncated && (allowScope === "once" || allowScope === "trust")) {
      return "Via screen · sends a guarded terminal keystroke.";
    }
    return "";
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
  const basePreface = toolDescriptionPreface(allowScope, options.canAttachTerminal, entry.truncated, entry.truncationReason);
  const channelPreface = transportDescriptionPreface(entry, allowScope);
  const preface = basePreface && channelPreface ? `${basePreface}\n${channelPreface}` : basePreface || channelPreface;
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

function buildToolRequest(entry: PendingApproval, options: { canAttachTerminal: boolean }): ProviderPermissionRequest {
  const allowScope = effectiveApprovalAllowScope(entry);
  const description = buildToolDescription(entry, options);
  const input = isPlainObject(entry.args) && entry.args.truncated !== true ? (entry.args as ProviderPermissionRequest["input"]) : undefined;
  const detail: ProviderToolCallDetail | undefined =
    entry.detail ??
    (!input && entry.reason
      ? { type: "plain_text", label: entry.toolName, text: truncateText(entry.reason, 400) }
      : undefined);
  const formattedOptions = entry.options?.length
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
        ...(entry.transport ? { transport: entry.transport } : {}),
        ...(entry.approvalMode ? { approvalMode: entry.approvalMode } : {}),
        ...(allowScope ? { allowScope } : {}),
        ...(formattedOptions ? { options: formattedOptions } : {}),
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

export function buildPermissionRequest(
  entry: PendingDecision,
  options: { canAttachTerminal: boolean },
): { request: ProviderPermissionRequest; headers: string[] } {
  if (entry.kind === "tool") return { request: buildToolRequest(entry, options), headers: [] };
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

export function buildDecisionRow(
  card: DecisionCardView,
  agentLabel: string,
  outcome: DecisionRowData["outcome"],
  source: DecisionSource,
  extra: {
    answer?: QuestionAnswer[];
    optionLabel?: string;
    optionScope?: ApprovalOptionScope;
    transport?: ApprovalTransport;
    confirmation?: DecisionConfirmation;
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
  const transport = extra.transport ?? (native.kind === "tool" ? native.transport : undefined);
  return {
    kind: native.kind, outcome, source,
    title: card.request.title ?? native.toolName,
    agentLabel,
    ...(answers?.length ? { answers } : {}),
    ...(optionLabel ? { optionLabel } : {}),
    ...(extra.optionScope !== undefined ? { optionScope: extra.optionScope } : {}),
    ...(transport !== undefined ? { transport } : {}),
    ...(extra.confirmation !== undefined ? { confirmation: extra.confirmation } : {}),
    ...(extra.note ? { note: extra.note } : {}),
    at: extra.at ?? new Date().toISOString(),
  };
}

export function buildPermissionResponse(card: DecisionCardView, record: DecisionRecord): ProviderPermissionResponse {
  const mux = { outcome: record.outcome, source: record.source };
  switch (record.outcome) {
    case "approved": return { behavior: "allow", selectedActionId: "allow" };
    case "denied": return { behavior: "deny", selectedActionId: "deny", message: "Denied in the terminal" };
    case "cancelled": return { behavior: "deny", message: "Cancelled in the terminal", interrupt: true };
    case "withdrawn": return { behavior: "deny", message: record.note ?? "Card withdrawn; decide in the terminal" };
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

export function parsePermissionDecision(card: DecisionCardView, response: ProviderPermissionResponse): Decision | { invalid: string } {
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
