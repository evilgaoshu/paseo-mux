import type {
  ProviderPermissionRequest,
  ProviderPermissionResponse,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
import type {
  ApprovalAllowScope,
  ApprovalOptionTarget,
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
import {
  MAX_APPROVAL_DESCRIPTION_CHARS,
  PERSISTENT_OPTION_WARNING,
  SESSION_OPTION_NOTE,
  buildToolActionsAndMap,
  collectActionableNonOnceOptions,
  type ApprovalActionPlan,
} from "./approvals-actions.js";
import {
  buildQuestionDecisionRowContent,
  buildQuestionPermissionRequest,
  parseQuestionPermissionDecision,
} from "./approvals-questions.js";

const MAX_DESCRIPTION_CHARS = MAX_APPROVAL_DESCRIPTION_CHARS;
/** Per-option label cap in the card's option list; the full dialog (with the command) is in the preview above it. */
const MAX_OPTION_LABEL_CHARS = 80;
/** Cap for the whole option list, so it can never crowd the dialog preview (≤ 1200 chars) out of the description. */
const MAX_OPTIONS_BLOCK_CHARS = 640;
const DESCRIPTION_SEPARATOR = "\n\n";
const TRUNCATED_DESCRIPTION_NOTE = "Preview truncated — inspect the full request in the terminal.";
const REQUESTING_TITLE_RE = /^([^:\n]+):\s*Requesting permission(?:\s+for)?:\s*(.+)$/i;
const SHELL_REASON_HEADER_RE = /^(?:command|bash command|shell command|run command)$/i;
const SHELL_REASON_REQUEST_RE = /^requesting permission(?:\s+for)?:\s*(.*)$/i;
/** Only the CLIs' stock wording: a question that says more ("… outside the sandbox?") is context and stays. */
const SHELL_REASON_QUESTION_RE =
  /^(?:run (?:this|the following) command|execute (?:this|the following) command|allow (?:this )?command|do you want to proceed|would you like to run (?:this|the following) command)\?$/i;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export interface DecisionCardView {
  native: PendingDecision;
  request: ProviderPermissionRequest;
  /** Question cards: the unique Paseo header of each question, same order as `native.questions`. */
  headers: string[];
  /** Tool cards: immutable 1:1 map from secondary option action IDs to their bound TUI option targets. */
  actionMap?: ReadonlyMap<string, ApprovalOptionTarget>;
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

function optionScopeBadge(
  opt: ApprovalOptionDescriptor,
  actionableNonOnceIndices?: ReadonlySet<number>,
): string {
  if (opt.workspaceTrust) return "Trust folder · persistent";
  if (opt.modeChange) return "Mode change · terminal only";
  const isActionable = Boolean(actionableNonOnceIndices?.has(opt.index));
  switch (opt.scope) {
    case "once": return "Allow once";
    case "session": return isActionable ? "Session" : "Session · terminal only";
    case "persistent": return isActionable ? "Persistent · saved" : "Persistent · terminal only";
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

/**
 * Formats the desktop TUI option list and scope labels for approval cards.
 * When `actionableNonOnceIndices` is non-empty, renders FULL (untruncated) labels for every actionable allow option
 * without the 640-char read-only cap; the caller enforces the 2048-char total description budget and fails closed
 * (suppressing all non-once actions) if the full text does not fit.
 */
export function formatApprovalOptions(
  options: readonly ApprovalOptionDescriptor[],
  allowScope?: ApprovalAllowScope,
  formatOpts?: { readonly actionableNonOnceIndices?: ReadonlySet<number> },
): string {
  if (options.length === 0) return "";
  const actionableNonOnceIndices = formatOpts?.actionableNonOnceIndices;
  const hasActionableNonOnce = Boolean(actionableNonOnceIndices && actionableNonOnceIndices.size > 0);
  const highlighted = options.filter((opt) => opt.highlighted);
  const workspaceTrustOptions = options.filter((opt) => opt.workspaceTrust === true && opt.scope === "persistent" && !opt.readOnly);
  const confirmable =
    highlighted.length === 1 &&
    (highlighted[0].scope === "once" ||
      highlighted[0].workspaceTrust === true ||
      (highlighted[0].scope === "deny" && workspaceTrustOptions.length === 1));
  const header = hasActionableNonOnce ? "Options on terminal:" : "Options on terminal (read-only):";
  const hint =
    allowScope === "none" || confirmable
      ? ""
      : allowScope === "trust"
        ? 'Select other options in the terminal; "Trust folder" only confirms a workspace-trust option.'
        : hasActionableNonOnce
          ? 'Mobile "Allow once" only confirms a highlighted "Allow once" option; use an option button below or change the selection in the terminal.'
          : 'Select non-once options in the terminal; mobile Allow only confirms a highlighted "Allow once" option.';
  const lines = [header];
  if (hasActionableNonOnce) {
    for (const opt of options) {
      const keepFullLabel = opt.scope === "once" || actionableNonOnceIndices!.has(opt.index);
      const labelText = keepFullLabel ? opt.label : truncateText(opt.label, MAX_OPTION_LABEL_CHARS);
      lines.push(`${opt.highlighted ? "▸" : " "} ${opt.index}. ${labelText} [${optionScopeBadge(opt, actionableNonOnceIndices)}]`);
    }
    if (hint) lines.push(hint);
    return lines.join("\n");
  }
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
  hasActionableNonOnce = false,
): string {
  if (entry.transport === "hook") {
    const waitSeconds =
      typeof entry.waitMs === "number" && Number.isFinite(entry.waitMs) && entry.waitMs > 0
        ? Math.max(1, Math.round(entry.waitMs / 1000))
        : null;
    const waitSuffix = waitSeconds !== null ? ` in ${waitSeconds}s` : "";
    const scopePart = !entry.truncated && allowScope === "once" && !hasActionableNonOnce ? " · one-time allow only" : "";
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

function terminalOnlyScopeLabel(opt: ApprovalOptionDescriptor): string {
  if (opt.modeChange) return "Mode change";
  if (opt.workspaceTrust) return "Trust folder";
  switch (opt.scope) {
    case "session": return "Session";
    case "persistent": return "Persistent";
    case "once": return "Allow once";
    case "deny": return "Deny";
    case null: return "Read-only";
  }
}

function isPrimaryAllowHighlighted(options: readonly ApprovalOptionDescriptor[]): boolean {
  const highlighted = options.filter((opt) => opt.highlighted);
  return highlighted.length === 1 && highlighted[0]!.scope === "once";
}

function findUnrepresentedTerminalOptions(
  options: readonly ApprovalOptionDescriptor[],
  actionableNonOnceIndices: ReadonlySet<number>,
): ApprovalOptionDescriptor[] | null {
  let onceCount = 0;
  let denyCount = 0;
  const unrepresented: ApprovalOptionDescriptor[] = [];
  for (const opt of options) {
    if (opt.scope === "once") {
      onceCount += 1;
      continue;
    }
    if (opt.scope === "deny") {
      denyCount += 1;
      continue;
    }
    if (!actionableNonOnceIndices.has(opt.index)) {
      unrepresented.push(opt);
    }
  }
  if (onceCount !== 1 || denyCount > 1) return null;
  return unrepresented;
}

function formatTerminalOnlyOptions(options: readonly ApprovalOptionDescriptor[]): string {
  if (options.length === 0) return "";
  const lines = ["Terminal only:"];
  for (const opt of options) {
    lines.push(`  ${opt.index}. ${truncateText(opt.label, MAX_OPTION_LABEL_CHARS)} [${terminalOnlyScopeLabel(opt)}]`);
  }
  return lines.join("\n");
}

function formatToolCardTitle(entry: PendingApproval, detail: ProviderToolCallDetail | undefined): string {
  const raw = entry.title || `Allow tool: ${entry.toolName}`;
  if (entry.truncated || detail?.type !== "shell") return raw;
  const match = raw.match(REQUESTING_TITLE_RE);
  if (!match) return raw;
  return `${match[1]!.trim()} · Run command`;
}

/**
 * Compacts `reason` next to a `shell` detail block: drops the generic shell header, `Requesting permission for:` and
 * stock `Run this command?` lines, and puts the command first, ahead of context such as `Reason: ...`.
 * The command itself must stay in the description: Paseo's push/desktop notification (`title - description`, cut at
 * 220 characters) and `paseo permit ls` (`description ?? title`) never show `detail`.
 */
function compactReasonForShellDetail(reason: string, detail: ProviderToolCallDetail | undefined, truncated?: boolean): string {
  if (!reason || truncated || detail?.type !== "shell") return reason;
  const cmdLines = detail.command
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (cmdLines.length === 0) return reason;

  const rawLines = reason.replace(/\r\n?/g, "\n").split("\n");
  const context: string[] = [];
  let cmdIdx = 0;
  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const reqMatch = trimmed.match(SHELL_REASON_REQUEST_RE);
    if (reqMatch) {
      const inlineTarget = reqMatch[1]?.trim() ?? "";
      if (!inlineTarget) continue;
      if (cmdLines.length === 1 && inlineTarget === cmdLines[0]) {
        cmdIdx = 1;
        continue;
      }
    }
    if (cmdIdx < cmdLines.length && trimmed.replace(/^\$\s+/, "") === cmdLines[cmdIdx]) {
      cmdIdx += 1;
      continue;
    }
    if (SHELL_REASON_HEADER_RE.test(trimmed) || SHELL_REASON_QUESTION_RE.test(trimmed)) {
      continue;
    }
    context.push(line.trimEnd());
  }
  // Not every command line was found: leave the dialog text as it is.
  if (cmdIdx < cmdLines.length) return reason;
  return [`$ ${detail.command}`, ...context].join("\n").trim();
}

function combineApprovalPreface(
  primaryPreface: string,
  channelPreface: string,
  compactScreenSuffix: boolean,
): string {
  if (primaryPreface && compactScreenSuffix) {
    return `${primaryPreface.replace(/\.$/, "")} · via screen`;
  }
  return primaryPreface && channelPreface ? `${primaryPreface}\n${channelPreface}` : primaryPreface || channelPreface;
}

/**
 * Attempts to build the complete, untruncated description for a multi-option card.
 * Returns `null` if ANY part of the request (args, command/reason, warning preface, or full actionable option text)
 * would be truncated or exceed `MAX_DESCRIPTION_CHARS`, causing the caller to suppress ALL non-once actions.
 */
function buildFullMultiOptionDescription(
  entry: PendingApproval,
  allowScope: ApprovalAllowScope | undefined,
  actionPlan: ApprovalActionPlan,
  detail: ProviderToolCallDetail | undefined,
): string | null {
  if (!entry.options?.length || actionPlan.actionableNonOnceIndices.size === 0) return null;
  const argsAlreadyTruncated = isPlainObject(entry.args) && entry.args.truncated === true;
  if (argsAlreadyTruncated) return null;
  const rawArgs = serializeArgs(entry.args);
  const scopePreface = actionPlan.hasActionablePersistent
    ? PERSISTENT_OPTION_WARNING
    : actionPlan.hasActionableSession
      ? SESSION_OPTION_NOTE
      : "";
  const channelPreface = transportDescriptionPreface(entry, allowScope, actionPlan.actionableNonOnceIndices.size > 0);
  const compactScreenSuffix =
    entry.transport === "screen" && !entry.truncated && allowScope === "once" && Boolean(scopePreface);
  const preface = combineApprovalPreface(scopePreface, channelPreface, compactScreenSuffix);

  const displayReason = entry.reason ? compactReasonForShellDetail(entry.reason, detail, entry.truncated) : "";

  // Preserve the full untruncated budget gate so oversized requests still fail closed to Allow-once-only.
  const fullOptionsBlock = formatApprovalOptions(entry.options, allowScope, {
    actionableNonOnceIndices: actionPlan.actionableNonOnceIndices,
  });
  const budgetParts: string[] = [];
  if (preface) budgetParts.push(preface);
  // Count whichever reason is longer: the dialog's own text, or the compacted one that is rendered.
  const gateReason = displayReason.length > (entry.reason?.length ?? 0) ? displayReason : entry.reason;
  if (gateReason) budgetParts.push(gateReason);
  budgetParts.push(fullOptionsBlock);
  if (rawArgs) budgetParts.push(rawArgs);
  if (budgetParts.join(DESCRIPTION_SEPARATOR).length > MAX_DESCRIPTION_CHARS) return null;

  // Render deduplicated description: omit redundant shell boilerplate and options already represented by buttons.
  const unrepresented =
    allowScope === "once" && isPrimaryAllowHighlighted(entry.options)
      ? findUnrepresentedTerminalOptions(entry.options, actionPlan.actionableNonOnceIndices)
      : null;
  const displayOptionsBlock =
    unrepresented !== null ? formatTerminalOnlyOptions(unrepresented) : fullOptionsBlock;

  const parts: string[] = [];
  if (preface) parts.push(preface);
  if (displayReason) parts.push(displayReason);
  if (displayOptionsBlock) parts.push(displayOptionsBlock);
  if (rawArgs) parts.push(rawArgs);
  return parts.join(DESCRIPTION_SEPARATOR);
}

/**
 * Card description: any scope/truncation preface first (never truncated or dropped), then the dialog preview
 * (it holds the question and the command being approved), then the bounded option list, then arguments with
 * whatever room is left, plus a truncation note whenever this formatter had to shorten or omit content.
 */
function buildToolDescription(
  entry: PendingApproval,
  options: { canAttachTerminal: boolean },
  detail: ProviderToolCallDetail | undefined,
): string {
  const allowScope = effectiveApprovalAllowScope(entry);
  const basePreface = toolDescriptionPreface(allowScope, options.canAttachTerminal, entry.truncated, entry.truncationReason);
  const channelPreface = transportDescriptionPreface(entry, allowScope);
  const preface = basePreface && channelPreface ? `${basePreface}\n${channelPreface}` : basePreface || channelPreface;
  const redundantSimpleOptions =
    !entry.truncated &&
    allowScope === "once" &&
    Boolean(entry.options?.length) &&
    isPrimaryAllowHighlighted(entry.options!) &&
    findUnrepresentedTerminalOptions(entry.options!, new Set())?.length === 0;
  const optionsBlock =
    entry.options?.length && !redundantSimpleOptions ? formatApprovalOptions(entry.options, allowScope) : "";
  const displayReason = entry.reason ? compactReasonForShellDetail(entry.reason, detail, entry.truncated) : "";
  const argsAlreadyTruncated = isPlainObject(entry.args) && entry.args.truncated === true;
  const rawArgs = argsAlreadyTruncated ? "" : serializeArgs(entry.args);
  const parts: string[] = preface ? [preface] : [];
  const remainingFrom = (current: readonly string[], reserve = 0): number => {
    const used = current.length === 0 ? 0 : current.join(DESCRIPTION_SEPARATOR).length + DESCRIPTION_SEPARATOR.length;
    return MAX_DESCRIPTION_CHARS - used - reserve;
  };
  if (!optionsBlock) {
    const baseReasonBudget = remainingFrom(parts);
    const willTruncateReason = Boolean(displayReason && displayReason.length > baseReasonBudget);
    const provisional = [...parts];
    if (displayReason && baseReasonBudget > 1) {
      provisional.push(truncateMiddle(displayReason, baseReasonBudget));
    }
    const provisionalArgsBudget = remainingFrom(provisional);
    const willTruncateOrDropArgs = Boolean(rawArgs && (provisionalArgsBudget <= 1 || rawArgs.length > provisionalArgsBudget));
    const needsTruncatedNote = !entry.truncated && (willTruncateReason || argsAlreadyTruncated || willTruncateOrDropArgs);
    const noteReserve = needsTruncatedNote ? TRUNCATED_DESCRIPTION_NOTE.length + DESCRIPTION_SEPARATOR.length : 0;
    if (displayReason) {
      const budget = remainingFrom(parts, noteReserve);
      if (budget > 1) parts.push(truncateMiddle(displayReason, budget));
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
  const willTruncateReason = Boolean(displayReason && displayReason.length > baseReasonBudget);
  const provisional = [...parts];
  if (displayReason && baseReasonBudget > 1) {
    provisional.push(truncateMiddle(displayReason, baseReasonBudget));
  }
  provisional.push(optionsBlock);
  const provisionalArgsBudget = remainingFrom(provisional);
  const willTruncateOrDropArgs = Boolean(rawArgs && (provisionalArgsBudget <= 1 || rawArgs.length > provisionalArgsBudget));
  const needsTruncatedNote = !entry.truncated && (willTruncateReason || argsAlreadyTruncated || willTruncateOrDropArgs);
  const noteReserve = needsTruncatedNote ? TRUNCATED_DESCRIPTION_NOTE.length + DESCRIPTION_SEPARATOR.length : 0;
  const reasonBudget = remainingFrom(parts, optionsReserve + noteReserve);
  if (displayReason && reasonBudget > 1) {
    parts.push(truncateMiddle(displayReason, reasonBudget));
  }
  parts.push(optionsBlock);
  const argsBudget = remainingFrom(parts, noteReserve);
  if (rawArgs && argsBudget > 1) parts.push(truncateText(rawArgs, argsBudget));
  if (needsTruncatedNote) parts.push(TRUNCATED_DESCRIPTION_NOTE);
  return parts.join(DESCRIPTION_SEPARATOR);
}

function buildToolRequest(
  entry: PendingApproval,
  options: { canAttachTerminal: boolean },
): { request: ProviderPermissionRequest; actionMap: ReadonlyMap<string, ApprovalOptionTarget> } {
  const allowScope = effectiveApprovalAllowScope(entry);
  const input = isPlainObject(entry.args) && entry.args.truncated !== true ? (entry.args as ProviderPermissionRequest["input"]) : undefined;
  const detail: ProviderToolCallDetail | undefined =
    entry.detail ??
    (!input && entry.reason
      ? { type: "plain_text", label: entry.toolName, text: truncateText(entry.reason, 400) }
      : undefined);
  const candidateNonOnce = collectActionableNonOnceOptions(entry, allowScope);
  let actionPlan: ApprovalActionPlan;
  let description: string;
  if (candidateNonOnce.length > 0) {
    const candidatePlan = buildToolActionsAndMap(entry, allowScope, candidateNonOnce);
    const fullDescription = buildFullMultiOptionDescription(entry, allowScope, candidatePlan, detail);
    if (fullDescription !== null) {
      actionPlan = candidatePlan;
      description = fullDescription;
    } else {
      // Fail closed: description budget would truncate an actionable option, command, or args — suppress ALL non-once actions.
      actionPlan = buildToolActionsAndMap(entry, allowScope, []);
      description = buildToolDescription(entry, options, detail);
    }
  } else {
    actionPlan = buildToolActionsAndMap(entry, allowScope, []);
    description = buildToolDescription(entry, options, detail);
  }
  const formattedOptions = entry.options?.length
    ? entry.options.map((opt) => ({
      index: opt.index,
      label: opt.label,
      scope: opt.scope,
      highlighted: opt.highlighted,
      readOnly: actionPlan.actionableNonOnceIndices.has(opt.index) ? false : opt.readOnly,
      ...(opt.workspaceTrust ? { workspaceTrust: true } : {}),
      ...(opt.modeChange ? { modeChange: true } : {}),
    }))
    : undefined;
  return {
    request: {
      id: entry.id, name: entry.toolName, kind: "tool", title: formatToolCardTitle(entry, detail),
      ...(description ? { description } : {}),
      ...(input ? { input } : {}),
      ...(detail ? { detail } : {}),
      actions: actionPlan.actions,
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
    },
    actionMap: actionPlan.actionMap,
  };
}

export function buildPermissionRequest(
  entry: PendingDecision,
  options: { canAttachTerminal: boolean },
): { request: ProviderPermissionRequest; headers: string[]; actionMap: ReadonlyMap<string, ApprovalOptionTarget> } {
  if (entry.kind === "tool") {
    const { request, actionMap } = buildToolRequest(entry, options);
    return { request, headers: [], actionMap };
  }
  const headers = uniqueHeaders(entry.questions);
  return buildQuestionPermissionRequest(entry, headers, options);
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
  const questionContent = native.kind === "question"
    ? buildQuestionDecisionRowContent(native, card.headers, card.request.title, extra.answer)
    : null;
  const optionLabel = extra.optionLabel?.trim();
  const transport = extra.transport ?? native.transport;
  const rowTitle =
    native.kind === "question"
      ? (questionContent?.title ?? card.request.title ?? "Question")
      : (native.title || card.request.title || native.toolName);
  return {
    kind: native.kind, outcome, source,
    title: rowTitle,
    agentLabel,
    ...(questionContent?.answers?.length ? { answers: questionContent.answers } : {}),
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
    const selectedActionId = response.selectedActionId;
    if (response.behavior === "deny") {
      if (selectedActionId !== undefined && selectedActionId !== "deny") {
        return { invalid: "The selected permission action does not match this card." };
      }
      const feedback = typeof response.message === "string" ? response.message.trim() : "";
      return feedback ? { type: "deny", feedback } : { type: "deny" };
    }
    const allowScope = effectiveApprovalAllowScope(native);
    const hasPrimaryAllow = card.request.actions
      ? card.request.actions.some((action) => action.id === "allow" && action.behavior === "allow")
      : allowScope !== "none";
    if (selectedActionId === undefined || selectedActionId === "allow") {
      if (!hasPrimaryAllow) {
        return { invalid: "This approval request cannot be allowed from Paseo." };
      }
      return { type: "allow" };
    }
    const boundOption = card.actionMap?.get(selectedActionId);
    if (!boundOption) {
      return { invalid: "The selected permission action is not valid for this card." };
    }
    return { type: "allow", actionId: selectedActionId, option: boundOption };
  }
  return parseQuestionPermissionDecision(native, card.headers, response, parseAnswer);
}
