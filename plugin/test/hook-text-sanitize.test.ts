import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_HOOK_TEXT_CHARS,
  formatHeadTailCommand,
  sanitizeHookCommand,
  sanitizeHookText,
} from "../server/harness/kit/hook-text-sanitize.js";
import {
  formatHeadTailCommand as reexportedFormatHeadTailCommand,
  sanitizeHookCommand as reexportedSanitizeHookCommand,
  sanitizeHookText as reexportedSanitizeHookText,
} from "../server/harness/tui-approval-hook.js";
import type {
  ApprovalTransport,
  DecisionConfirmation,
  DecisionRecord,
  PendingApproval,
} from "../server/harness/types.js";
import {
  ApprovalTransportSchema,
  DECISION_ROW_VERSION,
  DecisionConfirmationSchema,
  DecisionRowSchema,
} from "../shared/decision.js";

describe("kit/hook-text-sanitize", () => {
  it("exports sanitizeHookText with sanitizeHookCommand as an exact alias and re-exports from tui-approval-hook", () => {
    expect(sanitizeHookCommand).toBe(sanitizeHookText);
    expect(reexportedSanitizeHookText).toBe(sanitizeHookText);
    expect(reexportedSanitizeHookCommand).toBe(sanitizeHookText);
    expect(reexportedFormatHeadTailCommand).toBe(formatHeadTailCommand);
    expect(DEFAULT_MAX_HOOK_TEXT_CHARS).toBe(1200);
  });

  it("visibly escapes C0/C1 controls, ANSI sequences, bare CR, bidi/zero-width chars, and lone surrogates while keeping LF, TAB, and valid surrogate pairs", () => {
    const hostile =
      "echo \x1b[31mred\x1b[0m\r\n" +
      "\techo \x1b]0;title\x07\x9b2J\x9d0;osc\x9c\n" +
      "safe\rrm -rf /\x00\x08\x7f\n" +
      "bidi:\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069\n" +
      "zw:\u200b\u200c\u200d\u2028\u2029\u2060\ufeff\n" +
      "surrogates:\uD800high:\uDC00low:ok🚀";

    const clean = sanitizeHookText(hostile);

    expect(clean).toContain("\n\techo ");
    expect(clean).toContain("\\x1b[31mred\\x1b[0m");
    expect(clean).toContain("\\x1b]0;title\\x07");
    expect(clean).toContain("\\u009b2J\\u009d0;osc\\u009c");
    expect(clean).toContain("safe\\rrm -rf /\\x00\\x08\\x7f");
    expect(clean).toContain("surrogates:\\ud800high:\\udc00low:ok🚀");

    for (const escaped of [
      "\\u061c",
      "\\u200b",
      "\\u200c",
      "\\u200d",
      "\\u200e",
      "\\u200f",
      "\\u2028",
      "\\u2029",
      "\\u202a",
      "\\u202b",
      "\\u202c",
      "\\u202d",
      "\\u202e",
      "\\u2060",
      "\\u2066",
      "\\u2067",
      "\\u2068",
      "\\u2069",
      "\\ufeff",
    ]) {
      expect(clean, `expected visible escape ${escaped}`).toContain(escaped);
    }

    expect(clean).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2060\u2066-\u2069\ufeff]/);
    expect(clean.isWellFormed()).toBe(true);
  });

  it("preserves head and tail with omitted counts and respects DEFAULT_MAX_HOOK_TEXT_CHARS and surrogate boundaries", () => {
    expect(formatHeadTailCommand("ls -la")).toEqual({ text: "ls -la", truncated: false });

    const overDefault = `HEAD_START_${"a".repeat(DEFAULT_MAX_HOOK_TEXT_CHARS + 200)}_TAIL_END`;
    const defaultFormatted = formatHeadTailCommand(overDefault);
    expect(defaultFormatted.truncated).toBe(true);
    expect(defaultFormatted.text.length).toBeLessThanOrEqual(DEFAULT_MAX_HOOK_TEXT_CHARS);
    expect(defaultFormatted.text.startsWith("HEAD_START_")).toBe(true);
    expect(defaultFormatted.text.endsWith("_TAIL_END")).toBe(true);
    expect(defaultFormatted.text).toMatch(/… \[\d+ chars omitted\] …/);

    const multiline = [
      "export HEAD_MARKER=1",
      ...Array.from({ length: 60 }, (_, i) => `echo step-${String(i).padStart(2, "0")}`),
      "rm -rf TAIL_MARKER",
    ].join("\n");
    const multiFormatted = formatHeadTailCommand(multiline, 320);
    expect(multiFormatted.truncated).toBe(true);
    expect(multiFormatted.text.length).toBeLessThanOrEqual(320);
    expect(multiFormatted.text).toContain("export HEAD_MARKER=1");
    expect(multiFormatted.text).toContain("rm -rf TAIL_MARKER");
    expect(multiFormatted.text).toMatch(/… \[\d+ chars, \d+ lines omitted\] …/);

    const emojiLine = `H_${"🚀".repeat(200)}_T`;
    const emojiFormatted = formatHeadTailCommand(emojiLine, 120);
    expect(emojiFormatted.truncated).toBe(true);
    expect(emojiFormatted.text.length).toBeLessThanOrEqual(120);
    expect(emojiFormatted.text.startsWith("H_")).toBe(true);
    expect(emojiFormatted.text.endsWith("_T")).toBe(true);
    expect(emojiFormatted.text.isWellFormed()).toBe(true);

    const tinyBudget = formatHeadTailCommand("🚀abcdef", 1);
    expect(tinyBudget.truncated).toBe(true);
    expect(tinyBudget.text).toBe("");
    expect(tinyBudget.text.isWellFormed()).toBe(true);

    const compactBudget = formatHeadTailCommand("HEAD_PAYLOAD_TAIL_PAYLOAD", 10);
    expect(compactBudget.truncated).toBe(true);
    expect(compactBudget.text.length).toBeLessThanOrEqual(10);
    expect(compactBudget.text).toContain("\n…\n");
  });
});

describe("shared decision transport and confirmation schemas", () => {
  const baseRow = {
    kind: "tool" as const,
    outcome: "approved" as const,
    source: "paseo" as const,
    title: "Allow Bash",
    at: "2026-12-13T12:00:00.000Z",
  };

  it("keeps DECISION_ROW_VERSION at 1 and accepts legacy rows without transport or confirmation", () => {
    expect(DECISION_ROW_VERSION).toBe(1);
    const parsed = DecisionRowSchema.parse(baseRow);
    expect(parsed.transport).toBeUndefined();
    expect(parsed.confirmation).toBeUndefined();
  });

  it("accepts every valid ApprovalTransport and DecisionConfirmation value", () => {
    const transports: readonly ApprovalTransport[] = ["hook", "screen", "companion"];
    const confirmations: readonly DecisionConfirmation[] = [
      "pending",
      "confirmed",
      "unconfirmed",
      "contradicted",
    ];

    for (const transport of transports) {
      expect(ApprovalTransportSchema.parse(transport)).toBe(transport);
      for (const confirmation of confirmations) {
        expect(DecisionConfirmationSchema.parse(confirmation)).toBe(confirmation);
        const parsed = DecisionRowSchema.parse({ ...baseRow, transport, confirmation });
        expect(parsed.transport).toBe(transport);
        expect(parsed.confirmation).toBe(confirmation);
      }
    }

    const pendingSample: PendingApproval = {
      id: "hook-approval:test",
      kind: "tool",
      toolName: "Bash",
      title: "Allow Bash",
      transport: "hook",
      createdAt: "2026-12-13T12:00:00.000Z",
    };
    const recordSample: DecisionRecord = {
      seq: 1,
      id: pendingSample.id,
      kind: "tool",
      outcome: "approved",
      source: "paseo",
      transport: "hook",
      confirmation: "pending",
      at: "2026-12-13T12:00:00.000Z",
    };
    expect(pendingSample.transport).toBe("hook");
    expect(recordSample.confirmation).toBe("pending");
  });

  it("rejects invalid transport and confirmation enum values", () => {
    for (const badTransport of ["", "tui", "socket", "claude", 123, null]) {
      expect(ApprovalTransportSchema.safeParse(badTransport).success).toBe(false);
      expect(DecisionRowSchema.safeParse({ ...baseRow, transport: badTransport }).success).toBe(false);
    }

    for (const badConfirmation of ["", "applied", "failed", "unknown", 123, null]) {
      expect(DecisionConfirmationSchema.safeParse(badConfirmation).success).toBe(false);
      expect(DecisionRowSchema.safeParse({ ...baseRow, confirmation: badConfirmation }).success).toBe(false);
    }
  });
});
