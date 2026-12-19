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

export function buildQuestionPermissionRequest(
  entry: PendingQuestion,
  headers: string[],
  options: { canAttachTerminal: boolean },
): { request: ProviderPermissionRequest; headers: string[]; actionMap: typeof EMPTY_APPROVAL_ACTION_MAP } {
  const caps = resolveQuestionCapabilities(entry.capabilities);
  const description = entry.description ?? (!caps.answerable ? readOnlyQuestionNotice(options.canAttachTerminal) : undefined);
  const request: ProviderPermissionRequest = {
    id: entry.id, name: entry.toolName, kind: "question",
    title: entry.questions[0]?.question ?? "Question",
    ...(description ? { description } : {}),
    input: {
      questions: entry.questions.map((item, i) => ({
        question: item.question, header: headers[i],
        options: item.options.map((o) => ({ label: o.label, ...(o.description ? { description: o.description } : {}) })),
        multiSelect: item.multi, allowOther: caps.allowOther, allowEmpty: caps.allowEmpty ?? item.multi,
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
  const redact = native.redactDecisionRow === true;
  const given = response.updatedInput.answers;
  const headerSet = new Set(headers);
  for (const key of Object.keys(given)) {
    if (!headerSet.has(key)) return { invalid: redact ? "Unexpected answer key." : `Unexpected answer key "${key}".` };
  }
  const answers: QuestionAnswer[] = [];
  for (let i = 0; i < native.questions.length; i++) {
    const item = native.questions[i]!;
    const header = headers[i] ?? "Question";
    const refLabel = redact ? `#${i + 1}` : `"${header}"`;
    const allowEmpty = caps.allowEmpty ?? item.multi;
    if (!Object.hasOwn(given, header) || given[header] === undefined) {
      if (!allowEmpty) return { invalid: `No answer was given for ${refLabel}.` };
      answers.push({ id: item.id, selectedOptions: [] });
      continue;
    }
    const value = given[header];
    if (typeof value !== "string") return { invalid: `Invalid answer value for ${refLabel}.` };
    const parsed = parseAnswerFn(value, item.options.map((o) => o.label), item.multi);
    if (parsed.custom && !caps.allowOther) return { invalid: "Custom free-text answers are not supported for this question card." };
    if (!allowEmpty && !parsed.selected.length && !parsed.custom) return { invalid: `No answer was given for ${refLabel}.` };
    if (!item.multi && !parsed.custom && parsed.selected.length > 1) return { invalid: `Only one option may be selected for ${refLabel}.` };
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
