import type { ProviderPermissionRequest, ProviderPermissionResponse } from "@getpaseo/plugin/server/provider";
import type { DecisionRowData } from "../shared/decision.js";
import type { Decision, PendingQuestion, QuestionAnswer, QuestionCardCapabilities } from "./harness/types.js";
import { EMPTY_APPROVAL_ACTION_MAP } from "./approvals-actions.js";

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export interface ResolvedQuestionCapabilities {
  readonly allowOther: boolean;
  readonly allowEmpty: boolean | undefined;
  readonly answerable: boolean;
  readonly dismissLabel: string | null;
  readonly dismissBehavior: "chat" | "deny" | "none";
}

/** Resolve adapter-declared question capabilities with backward-compatible defaults when omitted. */
export function resolveQuestionCapabilities(caps?: QuestionCardCapabilities): ResolvedQuestionCapabilities {
  return {
    allowOther: caps?.allowOther ?? true,
    allowEmpty: caps?.allowEmpty,
    answerable: caps?.answerable ?? true,
    dismissLabel: caps?.dismissLabel === undefined ? "Chat instead" : caps.dismissLabel,
    dismissBehavior: caps?.dismissBehavior ?? "chat",
  };
}

export function readOnlyQuestionNotice(canAttachTerminal: boolean): string {
  return `This question can only be answered in the terminal${canAttachTerminal ? " (use Terminal from the chat input)" : ""}.`;
}

function formatReadOnlyQuestionText(question: string, notice: string): string {
  const banner = `> **Read-only:** ${notice.replace(/\r?\n/g, " ").trim()}`;
  return question.trim().length > 0 ? `${banner}\n\n${question}` : banner;
}

function invalidAnswerMessage(redacted: boolean, redactedMessage: string, detailedMessage: string): { invalid: string } {
  return { invalid: redacted ? redactedMessage : detailedMessage };
}

export function buildQuestionPermissionRequest(
  entry: PendingQuestion,
  headers: string[],
  options: { canAttachTerminal: boolean },
): { request: ProviderPermissionRequest; headers: string[]; actionMap: typeof EMPTY_APPROVAL_ACTION_MAP } {
  const caps = resolveQuestionCapabilities(entry.capabilities);
  const description = entry.description ?? (!caps.answerable ? readOnlyQuestionNotice(options.canAttachTerminal) : undefined);
  // Paseo's QuestionFormCard does not render `request.description` (and hides `header` on single-question cards),
  // so surface the read-only notice directly inside each rendered `question` Markdown block while keeping options visible.
  const readOnlyNotice = !caps.answerable ? (description ?? readOnlyQuestionNotice(options.canAttachTerminal)) : undefined;
  const request: ProviderPermissionRequest = {
    id: entry.id, name: entry.toolName, kind: "question",
    title: entry.questions[0]?.question ?? "Question",
    ...(description ? { description } : {}),
    input: {
      questions: entry.questions.map((item, i) => ({
        question: readOnlyNotice ? formatReadOnlyQuestionText(item.question, readOnlyNotice) : item.question,
        header: headers[i],
        options: item.options.map((o) => ({ label: o.label, ...(o.description ? { description: o.description } : {}) })),
        multiSelect: item.multi, allowOther: caps.allowOther, allowEmpty: caps.allowEmpty ?? item.multi,
        ...(readOnlyNotice && item.options.length === 0 ? { placeholder: "Answer in the terminal" } : {}),
        ...(caps.dismissLabel ? { dismissLabel: caps.dismissLabel } : {}),
      })),
    },
    metadata: {
      mux: {
        kind: "question", questionIds: entry.questions.map((item) => item.id), headers,
        ...(entry.capabilities !== undefined ? { answerable: caps.answerable } : {}),
        ...(entry.transport ? { transport: entry.transport } : {}),
        ...(entry.truncated ? { truncated: true, ...(entry.truncationReason ? { truncationReason: entry.truncationReason } : {}) } : {}),
      },
    },
  };
  return { request, headers, actionMap: EMPTY_APPROVAL_ACTION_MAP };
}

export function parseQuestionPermissionDecision(
  native: PendingQuestion,
  headers: readonly string[],
  response: ProviderPermissionResponse,
  parseAnswerFn: (raw: string, labels: readonly string[], multi: boolean) => { selected: string[]; custom: string | undefined },
): Decision | { invalid: string } {
  const caps = resolveQuestionCapabilities(native.capabilities);
  if (!caps.answerable) return { invalid: "This question can only be answered in the terminal." };
  if (response.behavior === "deny") {
    if (caps.dismissBehavior === "chat") return { type: "chat" };
    if (caps.dismissBehavior === "deny") return { type: "deny" };
    return { invalid: "Dismissing this question from Paseo is not supported; answer in the terminal." };
  }
  if (response.behavior !== "allow") return { invalid: "Unsupported permission response behavior." };
  if (native.questions.length === 0) return { invalid: "This question card has no questions." };
  if (!isPlainObject(response.updatedInput?.answers)) return { invalid: "Missing or invalid question answers payload." };
  const redacted = native.redactDecisionRow === true;
  const given = response.updatedInput.answers;
  const resolvedHeaders = native.questions.map((_, i) => headers[i] ?? "Question");
  const headerOwner = new Map<string, number>();
  const questionOwners = new Map<string, number[]>();
  for (let i = 0; i < native.questions.length; i++) {
    const header = resolvedHeaders[i]!;
    if (headerOwner.has(header)) return { invalid: "Ambiguous question headers." };
    headerOwner.set(header, i);
    const qText = native.questions[i]!.question;
    const owners = questionOwners.get(qText);
    if (owners) owners.push(i);
    else questionOwners.set(qText, [i]);
  }
  for (const key of Object.keys(given)) {
    const isHeader = headerOwner.has(key);
    const qOwners = questionOwners.get(key);
    if (!isHeader && !qOwners) {
      return invalidAnswerMessage(redacted, "Unexpected answer key.", `Unexpected answer key "${key}".`);
    }
    const raw = given[key];
    if (raw !== undefined && typeof raw !== "string") {
      return invalidAnswerMessage(redacted, "Invalid answer value.", `Invalid answer value for "${key}".`);
    }
    // Paseo >=0.21 writes both `answers[header]` and `answers[question]`; when multiple questions share the same
    // question text (and it is not any question's header), Paseo lets the later question overwrite the earlier one,
    // so accept the key as a known alias only when at least one sharing header is present and never extract from it.
    if (!isHeader && qOwners && qOwners.length > 1 && raw !== undefined) {
      const hasAnyOwnerHeader = qOwners.some((idx) => {
        const h = resolvedHeaders[idx]!;
        return Object.hasOwn(given, h) && given[h] !== undefined;
      });
      if (!hasAnyOwnerHeader) {
        return invalidAnswerMessage(redacted, "Ambiguous answer key.", `Ambiguous answer key "${key}".`);
      }
    }
  }
  const answers: QuestionAnswer[] = [];
  for (let i = 0; i < native.questions.length; i++) {
    const item = native.questions[i]!;
    const header = resolvedHeaders[i]!;
    const allowEmpty = caps.allowEmpty ?? item.multi;
    const hasHeader = Object.hasOwn(given, header) && given[header] !== undefined;
    const qText = item.question;
    const uniqueAlias =
      qText !== header && (questionOwners.get(qText)?.length ?? 0) === 1 && !headerOwner.has(qText)
        ? qText
        : undefined;
    const hasAlias = uniqueAlias !== undefined && Object.hasOwn(given, uniqueAlias) && given[uniqueAlias] !== undefined;
    const collidingOthers = (questionOwners.get(header) ?? []).filter((j) => j !== i);
    if (hasHeader && collidingOthers.length > 0 && !hasAlias) {
      for (const j of collidingOthers) {
        const otherHeader = resolvedHeaders[j]!;
        const hasOtherHeader = Object.hasOwn(given, otherHeader) && given[otherHeader] !== undefined;
        if (!hasOtherHeader || given[otherHeader] === given[header]) {
          return invalidAnswerMessage(redacted, "Ambiguous answer key.", `Ambiguous answer key "${header}".`);
        }
      }
    }
    let value: string;
    if (hasHeader && hasAlias) {
      if (given[header] !== given[uniqueAlias]) {
        return invalidAnswerMessage(
          redacted,
          "Conflicting answers were given for a question.",
          `Conflicting answers were given for "${header}".`,
        );
      }
      value = given[header] as string;
    } else if (hasHeader) {
      value = given[header] as string;
    } else if (hasAlias) {
      value = given[uniqueAlias] as string;
    } else {
      if (!allowEmpty) {
        return invalidAnswerMessage(
          redacted,
          "No answer was given for a required question.",
          `No answer was given for "${header}".`,
        );
      }
      answers.push({ id: item.id, selectedOptions: [] });
      continue;
    }
    const parsed = parseAnswerFn(value, item.options.map((o) => o.label), item.multi);
    if (parsed.custom && !caps.allowOther) return { invalid: "Custom free-text answers are not supported for this question card." };
    if (!allowEmpty && !parsed.selected.length && !parsed.custom) {
      return invalidAnswerMessage(
        redacted,
        "No answer was given for a required question.",
        `No answer was given for "${header}".`,
      );
    }
    if (!item.multi && !parsed.custom && parsed.selected.length > 1) {
      return invalidAnswerMessage(
        redacted,
        "Only one option may be selected.",
        `Only one option may be selected for "${header}".`,
      );
    }
    answers.push({ id: item.id, selectedOptions: parsed.selected, ...(parsed.custom ? { customInput: parsed.custom } : {}) });
  }
  return { type: "answer", answers };
}

export function buildQuestionDecisionRowContent(
  native: PendingQuestion,
  headers: readonly string[],
  requestTitle: string | undefined,
  extraAnswer: QuestionAnswer[] | undefined,
): { title: string; answers?: DecisionRowData["answers"] } {
  if (native.redactDecisionRow === true) return { title: "Question" };
  const answers = extraAnswer?.flatMap((answer) => {
    const index = native.questions.findIndex((item) => item.id === answer.id);
    return index < 0 ? [] : [{ header: headers[index] ?? "Question", selected: [...answer.selectedOptions], ...(answer.customInput ? { custom: answer.customInput } : {}) }];
  });
  return { title: requestTitle ?? native.toolName, ...(answers?.length ? { answers } : {}) };
}
