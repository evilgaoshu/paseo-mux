import { z } from "zod";

/** Timeline row that records how an approval or question was decided (P3.6). Shared by the server (emits) and the client (renders). */
export const DECISION_PLUGIN_ID = "paseo-mux";
export const DECISION_ROW_KIND = "mux-decision";
export const DECISION_ROW_VERSION = 1;

export const ApprovalOptionScopeSchema = z.enum(["once", "session", "persistent", "deny"]);
export type ApprovalOptionScope = z.infer<typeof ApprovalOptionScopeSchema>;

export const ApprovalTransportSchema = z.enum(["hook", "screen", "companion"]);
export type ApprovalTransport = z.infer<typeof ApprovalTransportSchema>;

export const DecisionConfirmationSchema = z.enum(["pending", "confirmed", "unconfirmed", "contradicted"]);
export type DecisionConfirmation = z.infer<typeof DecisionConfirmationSchema>;

export interface ApprovalOptionDescriptor {
  /** 1-based option index as shown in the TUI (or sequential 1-based order for unnumbered lists). */
  index: number;
  /** Classified authorization scope, or `null` when unrecognized (fail-closed -> read-only). */
  scope: ApprovalOptionScope | null;
  /** Option label with cursor glyph and leading index stripped. */
  label: string;
  /** Harness-specific key sequence to select this option, or `null` when unrecognized/unmappable. */
  keySequence: readonly string[] | null;
  /** True when the harness selection cursor uniquely highlights this option. */
  highlighted: boolean;
  /**
   * True when the primary Allow action must not confirm this option: unrecognized options and session/persistent
   * scopes (except workspace trust). A narrow session/persistent option may still get its own secondary button.
   */
  readOnly: boolean;
  /**
   * The affirmative answer of a workspace-trust dialog ("Do you trust the files in this folder?").
   * Trusting a folder is saved for good, so its scope is `"persistent"`; it is the one persistent option
   * mobile Allow may still confirm, because an agent launched from Paseo can be stuck on it at startup.
   */
  workspaceTrust?: boolean;
  /**
   * A session/persistent grant that switches the agent's mode or stops it prompting (auto mode, accept edits, bypass,
   * "all"/"every" grants) instead of remembering one narrow command/path rule. Always read-only on cards.
   */
  modeChange?: boolean;
  /** True when the parsed option label shows evidence of TUI truncation/cut-off (must never be confirmed). */
  truncated?: boolean;
}

export const DecisionRowSchema = z.object({
  kind: z.enum(["tool", "question"]),
  outcome: z.enum(["approved", "denied", "answered", "cancelled", "timed_out", "chat", "withdrawn"]),
  source: z.enum(["paseo", "terminal", "system"]),
  title: z.string(),
  /** Display name of the harness, e.g. the one that timed a question out. */
  agentLabel: z.string().optional(),
  answers: z.array(z.object({
    header: z.string(),
    selected: z.array(z.string()),
    custom: z.string().optional(),
  })).optional(),
  optionLabel: z.string().optional(),
  optionScope: ApprovalOptionScopeSchema.optional(),
  transport: ApprovalTransportSchema.optional(),
  confirmation: DecisionConfirmationSchema.optional(),
  note: z.string().optional(),
  at: z.string(),
});
export type DecisionRowData = z.infer<typeof DecisionRowSchema>;

export function formatOptionScope(scope: ApprovalOptionScope | null): string {
  switch (scope) {
    case "once": return "Allow once";
    case "session": return "Session";
    case "persistent": return "Persistent";
    case "deny": return "Deny";
    case null: return "Read-only (terminal only)";
  }
}

export function describeDecisionOption(data: Pick<DecisionRowData, "optionLabel" | "optionScope">): string | null {
  const label = data.optionLabel?.trim() ?? "";
  if (label && data.optionScope) return `${label} (${formatOptionScope(data.optionScope)})`;
  if (label) return label;
  if (data.optionScope) return formatOptionScope(data.optionScope);
  return null;
}

function where(data: DecisionRowData): string {
  return data.source === "paseo" ? "Paseo" : data.source === "terminal" ? "the terminal" : data.agentLabel ?? "the agent";
}

function describeAnswers(data: DecisionRowData): string {
  return (data.answers ?? [])
    .map((answer) => {
      const parts = [...answer.selected, ...(answer.custom ? [answer.custom] : [])];
      return `${answer.header}: ${parts.join(", ")}`;
    })
    .join("; ");
}

/** One-line human summary; the only wording the row ever shows. */
export function describeDecision(data: DecisionRowData): string {
  const at = where(data);
  if (data.confirmation) {
    const agent = data.agentLabel ?? "the agent";
    const via =
      data.transport === "hook"
        ? " via hook"
        : data.transport === "screen"
          ? " via screen"
          : data.transport === "companion"
            ? " via companion"
            : "";
    switch (data.confirmation) {
      case "pending":
        if (data.outcome === "approved") return `Allow sent to ${agent}${via}`;
        if (data.outcome === "denied") return `Deny sent to ${agent}${via}`;
        break;
      case "contradicted":
        return "The terminal answered first; Paseo's choice was not applied";
      case "unconfirmed":
        return `Sent${via}; ${agent} did not confirm. Check the terminal`;
      case "confirmed":
        break;
    }
  }
  switch (data.outcome) {
    case "approved": return `Approved in ${at}`;
    case "denied": return `Denied in ${at}`;
    case "answered": {
      const answers = describeAnswers(data);
      return answers ? `Answered in ${at}: ${answers}` : `Answered in ${at}`;
    }
    case "cancelled": return `Cancelled in ${at}`;
    case "timed_out": {
      const answers = describeAnswers(data);
      return `Timed out in ${at} (default option used)${answers ? `: ${answers}` : ""}`;
    }
    case "chat": return "Chat instead";
    case "withdrawn": return data.note ?? "Card withdrawn; decide in the terminal";
  }
}
