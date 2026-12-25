import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  DECISION_ROW_VERSION,
  DecisionRowSchema,
  describeDecision,
  type ApprovalTransport,
  type DecisionConfirmation,
  type DecisionRowData,
} from "../shared/decision.js";
import {
  COLLAPSED_TITLE_LINES,
  buildDecisionAccessibilityLabel,
  decisionBadgeColors,
  decisionColors,
  decisionConfirmationBadge,
  decisionHeadline,
  decisionInlineMeta,
  decisionPresentation,
  decisionScopeBadge,
  decisionSourceSummary,
  decisionTransportBadge,
  formatDecisionTime,
  hasDecisionDetails,
  isLongDecisionContent,
  isLongDecisionOption,
  isLongDecisionTitle,
  parseDecisionTarget,
} from "../client/decision.js";
import {
  compositeOver,
  contrastRatio,
  derivePalette,
  parseColor,
  type ThemeColors,
} from "../client/ui/theme-colors.js";

// Controllable hook state so we can render DecisionRow and exercise tap-to-expand without a DOM.
let stateSlots: unknown[] = [];
let stateCursor = 0;

function resetHooks(): void {
  stateSlots = [];
  stateCursor = 0;
}

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useState: <T,>(init: T | (() => T)) => {
      const idx = stateCursor++;
      if (!(idx in stateSlots)) {
        stateSlots[idx] = typeof init === "function" ? (init as () => T)() : init;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        stateSlots[idx] = typeof next === "function" ? (next as (prev: T) => T)(stateSlots[idx] as T) : next;
      };
      return [stateSlots[idx] as T, setState] as const;
    },
    useMemo: <T,>(fn: () => T) => fn(),
  };
});

vi.mock("react-native", () => ({
  Pressable: "Pressable",
  Text: "Text",
  View: "View",
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
}));

interface ElementNode {
  type: unknown;
  props?: Record<string, unknown>;
}

function collectElements(node: unknown, predicate: (el: ElementNode) => boolean, out: ElementNode[] = []): ElementNode[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  const el = node as ElementNode;
  if ("type" in el) {
    if (predicate(el)) out.push(el);
    if (el.props && "children" in el.props) collectElements(el.props.children, predicate, out);
  }
  return out;
}

function textContent(el: ElementNode): string {
  const children = el.props?.children;
  if (typeof children === "string" || typeof children === "number") return String(children);
  if (Array.isArray(children)) return children.filter((c) => typeof c === "string" || typeof c === "number").join("");
  return "";
}

const DARK_COLORS: ThemeColors = {
  surface0: "#181B1A",
  surface1: "#1E2120",
  surface2: "#272A29",
  border: "#252B2A",
  foreground: "#fafafa",
  foregroundMuted: "#A1A5A4",
  accent: "#20744A",
  accentForeground: "#ffffff",
  statusSuccess: "#6cb17b",
  statusWarning: "#c09664",
  statusDanger: "#d8847b",
};

const LIGHT_COLORS: ThemeColors = {
  surface0: "#ffffff",
  surface1: "#fafafa",
  surface2: "#f4f4f5",
  border: "#e4e4e7",
  foreground: "#1a1a1e",
  foregroundMuted: "#71717a",
  accent: "#20744A",
  accentForeground: "#ffffff",
  statusSuccess: "#3e704a",
  statusWarning: "#7b5d39",
  statusDanger: "#9d433b",
};

const darkTheme = { colors: DARK_COLORS } as unknown as PluginTheme;
const lightTheme = { colors: LIGHT_COLORS } as unknown as PluginTheme;

const NOW = Date.parse("2026-11-12T15:00:00.000Z");

describe("decision presentation helpers", () => {
  it("maps every outcome to a semantic tone and Lucide icon name", () => {
    expect(decisionPresentation("approved")).toEqual({ tone: "success", icon: "CircleCheck" });
    expect(decisionPresentation("answered")).toEqual({ tone: "success", icon: "CircleCheck" });
    expect(decisionPresentation("denied")).toEqual({ tone: "danger", icon: "CircleX" });
    expect(decisionPresentation("cancelled")).toEqual({ tone: "danger", icon: "CircleX" });
    expect(decisionPresentation("timed_out")).toEqual({ tone: "warning", icon: "CircleAlert" });
    expect(decisionPresentation("withdrawn")).toEqual({ tone: "warning", icon: "CircleAlert" });
    expect(decisionPresentation("chat")).toEqual({ tone: "muted", icon: "CornerDownLeft" });
  });

  it("derives distinct, WCAG AA readable semantic colors for light and dark themes", () => {
    for (const colors of [DARK_COLORS, LIGHT_COLORS]) {
      const palette = derivePalette(colors);
      const approved = decisionColors(colors, palette, "success");
      const denied = decisionColors(colors, palette, "danger");
      const warn = decisionColors(colors, palette, "warning");
      const muted = decisionColors(colors, palette, "muted");

      expect(approved.border).toBe(palette.statusSuccess);
      expect(denied.border).toBe(palette.statusDanger);
      expect(warn.border).toBe(palette.statusWarning);
      expect(muted.border).toBe(colors.border);
      expect(muted.text).toBe(colors.foreground);

      expect(new Set([approved.border, denied.border, warn.border, muted.border]).size).toBe(4);
      for (const tone of [approved, denied, warn]) {
        expect(contrastRatio(tone.text, colors.surface0)!).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("formats decision time from data.at, falls back to item timestamp, and never throws on hostile dates", () => {
    expect(formatDecisionTime("2026-11-12T13:10:00.000Z", new Date(NOW), NOW, "UTC")).toBe("13:10");
    expect(formatDecisionTime("2026-11-11T13:10:00.000Z", new Date(NOW), NOW, "UTC")).toBe("11 Nov 13:10");
    expect(formatDecisionTime("not-a-date", new Date("2026-11-12T09:05:00.000Z"), NOW, "UTC")).toBe("09:05");
    expect(formatDecisionTime("", null, NOW, "UTC")).toBeNull();
    expect(() => formatDecisionTime("+275760-09-13T00:00:00.000Z", new Date(Number.NaN), NOW, "UTC")).not.toThrow();
    expect(formatDecisionTime("+275760-09-14T00:00:00.000Z", new Date(Number.NaN), NOW, "UTC")).toBeNull();
  });

  it("detects long or multi-line titles beyond the collapsed line limit", () => {
    expect(isLongDecisionTitle("Allow tool: bash")).toBe(false);
    expect(isLongDecisionTitle("a\nb")).toBe(true);
    expect(isLongDecisionTitle("x".repeat(101))).toBe(true);
  });

  it("extracts compact headlines, scope badges, parsed command targets, and inline metadata", () => {
    const agyRow: DecisionRowData = {
      kind: "tool",
      outcome: "approved",
      source: "paseo",
      title: "Antigravity: Requesting permission for: date -u",
      agentLabel: "Antigravity",
      optionLabel: "Yes, and always allow in this conversation for commands that start with 'date'",
      optionScope: "session",
      transport: "screen",
      at: "2026-11-12T13:10:00.000Z",
    };
    expect(decisionHeadline(agyRow)).toBe("Approved");
    expect(decisionHeadline({ ...agyRow, source: "terminal" })).toBe("Approved in terminal");
    expect(decisionHeadline({ ...agyRow, outcome: "denied" })).toBe("Denied");
    expect(decisionHeadline({ ...agyRow, outcome: "denied", source: "terminal" })).toBe("Denied in terminal");
    expect(decisionHeadline({ ...agyRow, confirmation: "pending" })).toBe("Allow sent to Antigravity via screen");
    expect(decisionHeadline({ ...agyRow, confirmation: "unconfirmed" })).toBe("Sent via screen; Antigravity did not confirm. Check the terminal");
    expect(decisionHeadline({ ...agyRow, confirmation: "contradicted" })).toBe("The terminal answered first; Paseo's choice was not applied");

    expect(decisionScopeBadge({ optionScope: "session" })).toEqual({ label: "Session", tone: "success" });
    expect(decisionScopeBadge({ optionScope: "persistent" })).toEqual({ label: "Persistent", tone: "warning" });
    expect(decisionScopeBadge({ optionScope: "once" })).toBeNull();
    expect(decisionScopeBadge({ optionScope: "deny" })).toBeNull();

    const parsed = parseDecisionTarget(agyRow);
    expect(parsed).toEqual({ agent: "Antigravity", target: "date -u", isCommandLike: true });
    expect(parseDecisionTarget({ kind: "question", title: "Question", agentLabel: "Claude Code" })).toEqual({
      agent: "Claude Code",
      target: "Question",
      isCommandLike: false,
    });
    expect(parseDecisionTarget({ kind: "tool", title: "Claude Code: Allow Bash", agentLabel: "Claude Code" })).toEqual({
      agent: "Claude Code",
      target: "Allow Bash",
      isCommandLike: false,
    });

    expect(decisionInlineMeta(agyRow, parsed.agent, "Approved")).toBe("Antigravity · via screen");
    expect(decisionInlineMeta({ ...agyRow, source: "terminal" }, parsed.agent, "Approved in terminal")).toBe("Antigravity");
    expect(decisionInlineMeta(agyRow, parsed.agent, "Allow sent to Antigravity via screen")).toBeNull();
    expect(decisionSourceSummary(agyRow)).toBe("Paseo (via screen keystroke)");
    expect(decisionSourceSummary({ source: "paseo", transport: "hook" })).toBe("Paseo (via hook)");
    expect(decisionSourceSummary({ source: "terminal", transport: "screen" })).toBeNull();

    expect(hasDecisionDetails({ optionLabel: undefined }, "date -u")).toBe(false);
    expect(hasDecisionDetails({ optionLabel: agyRow.optionLabel }, "date -u")).toBe(true);
    expect(hasDecisionDetails({ optionLabel: undefined }, "line 1\nline 2")).toBe(true);
  });

  it("detects long or multi-line decision options and combined decision content", () => {
    expect(isLongDecisionOption(null)).toBe(false);
    expect(isLongDecisionOption("Yes (Allow once)")).toBe(false);
    expect(isLongDecisionOption("line1\nline2")).toBe(false);
    expect(isLongDecisionOption("line1\nline2\nline3")).toBe(true);
    expect(isLongDecisionOption("x".repeat(81))).toBe(true);
    expect(isLongDecisionContent("Short title", "Short option")).toBe(false);
    expect(isLongDecisionContent("Short title", "x".repeat(81))).toBe(true);
    expect(isLongDecisionContent("x".repeat(141), "Short option")).toBe(true);
  });

  it("maps confirmation states in decisionPresentation so pending and unconfirmed are never success", () => {
    for (const outcome of ["approved", "denied", "answered", "cancelled"] as const) {
      expect(decisionPresentation(outcome, "pending")).toEqual({ tone: "muted", icon: "Clock" });
      expect(decisionPresentation(outcome, "unconfirmed")).toEqual({ tone: "warning", icon: "CircleHelp" });
      expect(decisionPresentation(outcome, "contradicted")).toEqual({ tone: "danger", icon: "TriangleAlert" });
      expect(decisionPresentation(outcome, "confirmed")).toEqual(decisionPresentation(outcome));
      expect(decisionPresentation(outcome, undefined)).toEqual(decisionPresentation(outcome));
    }
    expect(decisionPresentation("approved", "pending").tone).not.toBe("success");
    expect(decisionPresentation("approved", "pending").tone).not.toBe("accent");
    expect(decisionPresentation("approved", "unconfirmed").tone).not.toBe("success");
    expect(decisionPresentation("approved", "unconfirmed").icon).not.toBe("CircleCheck");
  });

  it("returns transport badges only for Paseo-initiated rows and resolves confirmation badges + Paseo pill colors", () => {
    expect(decisionTransportBadge({ source: "paseo", transport: "hook" })).toEqual({
      icon: "Zap",
      label: "via hook",
      tone: "muted",
    });
    expect(decisionTransportBadge({ source: "paseo", transport: "screen" })).toEqual({
      icon: "Terminal",
      label: "via screen",
      tone: "muted",
    });
    expect(decisionTransportBadge({ source: "paseo", transport: "companion" })).toEqual({
      icon: "Link2",
      label: "via companion",
      tone: "muted",
    });
    expect(decisionTransportBadge({ source: "paseo", transport: undefined })).toBeNull();
    for (const source of ["terminal", "system"] as const) {
      for (const transport of [undefined, "hook", "screen", "companion"] as const) {
        expect(decisionTransportBadge({ source, transport })).toBeNull();
      }
    }

    expect(decisionConfirmationBadge({ outcome: "approved", confirmation: undefined })).toBeNull();
    expect(decisionConfirmationBadge({ outcome: "approved", confirmation: "pending" })).toEqual({
      icon: "Clock",
      label: "Awaiting confirmation",
      tone: "muted",
    });
    expect(decisionConfirmationBadge({ outcome: "approved", confirmation: "confirmed" })).toEqual({
      icon: "Check",
      label: "Confirmed",
      tone: "success",
    });
    expect(decisionConfirmationBadge({ outcome: "answered", confirmation: "confirmed" })).toEqual({
      icon: "Check",
      label: "Confirmed",
      tone: "success",
    });
    expect(decisionConfirmationBadge({ outcome: "denied", confirmation: "confirmed" })).toEqual({
      icon: "Check",
      label: "Confirmed",
      tone: "muted",
    });
    expect(decisionConfirmationBadge({ outcome: "approved", confirmation: "unconfirmed" })).toEqual({
      icon: "CircleHelp",
      label: "Unconfirmed",
      tone: "warning",
    });
    expect(decisionConfirmationBadge({ outcome: "denied", confirmation: "contradicted" })).toEqual({
      icon: "TriangleAlert",
      label: "Not applied",
      tone: "danger",
    });

    for (const colors of [DARK_COLORS, LIGHT_COLORS]) {
      const palette = derivePalette(colors);
      expect(decisionBadgeColors(colors, palette, "muted")).toEqual({
        backgroundColor: palette.surface3,
        borderColor: palette.pillBorder,
        icon: colors.foregroundMuted,
        text: colors.foregroundMuted,
      });
      expect(decisionBadgeColors(colors, palette, "success")).toEqual({
        backgroundColor: palette.successTint,
        borderColor: "transparent",
        icon: palette.statusSuccess,
        text: palette.statusSuccess,
      });
      expect(decisionBadgeColors(colors, palette, "warning")).toEqual({
        backgroundColor: palette.warningTint,
        borderColor: "transparent",
        icon: palette.statusWarning,
        text: palette.statusWarning,
      });
      expect(decisionBadgeColors(colors, palette, "danger")).toEqual({
        backgroundColor: palette.dangerTint,
        borderColor: "transparent",
        icon: palette.statusDanger,
        text: palette.statusDanger,
      });
      expect(decisionBadgeColors(colors, palette, "danger", true)).toEqual({
        backgroundColor: palette.dangerTint,
        borderColor: palette.statusDanger,
        icon: palette.statusDanger,
        text: palette.statusDanger,
      });
    }
  });

  it("generalizes describeDecision across all transports and confirmations without altering legacy or hook wording", () => {
    expect(DECISION_ROW_VERSION).toBe(1);
    const transports: ReadonlyArray<ApprovalTransport | undefined> = [undefined, "hook", "screen", "companion"];
    const confirmations: ReadonlyArray<DecisionConfirmation | undefined> = [
      undefined,
      "pending",
      "confirmed",
      "unconfirmed",
      "contradicted",
    ];

    for (const transport of transports) {
      const via = transport ? ` via ${transport}` : "";
      for (const confirmation of confirmations) {
        for (const outcome of ["approved", "denied"] as const) {
          const data: DecisionRowData = {
            kind: "tool",
            outcome,
            source: "paseo",
            title: "Claude Code: Allow Bash",
            agentLabel: "Claude Code",
            ...(transport ? { transport } : {}),
            ...(confirmation ? { confirmation } : {}),
            at: "2026-11-12T13:10:00.000Z",
          };
          const text = describeDecision(data);
          if (confirmation === "pending") {
            expect(text).toBe(outcome === "approved" ? `Allow sent to Claude Code${via}` : `Deny sent to Claude Code${via}`);
            expect(text).not.toContain("Approved");
            expect(text).not.toContain("Denied");
          } else if (confirmation === "unconfirmed") {
            expect(text).toBe(`Sent${via}; Claude Code did not confirm. Check the terminal`);
            expect(text).not.toContain("Approved");
          } else if (confirmation === "contradicted") {
            expect(text).toBe("The terminal answered first; Paseo's choice was not applied");
          } else {
            expect(text).toBe(outcome === "approved" ? "Approved in Paseo" : "Denied in Paseo");
          }
        }
      }
    }
  });

  it("builds accessibility labels identically for legacy rows and cleanly integrates transport + confirmation badges", () => {
    expect(
      buildDecisionAccessibilityLabel({
        summary: "Approved in Paseo",
        transportBadge: null,
        confirmationBadge: null,
        timeText: "13:10",
        title: "Claude Code: Allow Bash",
        optionText: "Yes (Allow once)",
      }),
    ).toBe("Approved in Paseo, 13:10, Claude Code: Allow Bash, Yes (Allow once)");

    expect(
      buildDecisionAccessibilityLabel({
        summary: "Approved in Paseo",
        transportBadge: { icon: "Zap", label: "via hook", tone: "muted" },
        confirmationBadge: null,
        timeText: "2:14 PM",
        title: "Claude Code: Allow Bash",
      }),
    ).toBe("Approved in Paseo via hook, 2:14 PM, Claude Code: Allow Bash");

    expect(
      buildDecisionAccessibilityLabel({
        summary: "Allow sent to Claude Code via hook",
        transportBadge: { icon: "Zap", label: "via hook", tone: "muted" },
        confirmationBadge: { icon: "Clock", label: "Awaiting confirmation", tone: "muted" },
        timeText: "13:10",
        title: "Claude Code: Allow Bash",
      }),
    ).toBe("Allow sent to Claude Code via hook, Awaiting confirmation, 13:10, Claude Code: Allow Bash");

    expect(
      buildDecisionAccessibilityLabel({
        summary: "The terminal answered first; Paseo's choice was not applied",
        transportBadge: { icon: "Zap", label: "via hook", tone: "muted" },
        confirmationBadge: { icon: "TriangleAlert", label: "Not applied", tone: "danger" },
        timeText: "13:10",
        title: "Claude Code: Allow Bash",
      }),
    ).toBe("The terminal answered first; Paseo's choice was not applied, via hook, Not applied, 13:10, Claude Code: Allow Bash");
  });

  it("strips unknown tool_input fields in DecisionRowSchema so raw hook payloads never reach DecisionRow", () => {
    const parsed = DecisionRowSchema.parse({
      kind: "tool",
      outcome: "approved",
      source: "paseo",
      title: "Claude Code: Allow Bash",
      transport: "hook",
      confirmation: "pending",
      at: "2026-11-12T13:10:00.000Z",
      tool_input: { command: "echo SUPER_SECRET_TOKEN" },
    });
    expect("tool_input" in parsed).toBe(false);
    expect(JSON.stringify(parsed)).not.toContain("SUPER_SECRET_TOKEN");
  });
});

describe("DecisionRow component", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    resetHooks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function renderDecisionRow(
    data: DecisionRowData,
    opts: { theme?: PluginTheme; timestamp?: Date } = {},
  ): Promise<ElementNode> {
    stateCursor = 0;
    const modPath = "../client/decision-row.js";
    const { DecisionRow } = (await import(modPath)) as {
      DecisionRow: (props: Record<string, unknown>) => {
        type: { $$typeof?: symbol; type: (props: Record<string, unknown>) => ElementNode };
        props: Record<string, unknown>;
      };
    };
    const wrapped = DecisionRow({
      agentId: "agent-1",
      item: { type: "plugin", kind: "mux-decision", version: 1, data },
      theme: opts.theme ?? darkTheme,
      timestamp: opts.timestamp ?? new Date(NOW),
      host: { id: "local", label: "Local" },
      layout: { compact: true, platform: "ios" },
    });
    return wrapped.type.type(wrapped.props);
  }

  it("exports DecisionRow as a plain function wrapping a React.memo child and enforces a >= 44pt minimum touch target", async () => {
    const modPath = "../client/decision-row.js";
    const { DecisionRow } = (await import(modPath)) as {
      DecisionRow: (props: Record<string, unknown>) => { type: { $$typeof?: symbol } };
    };
    // Paseo's client loader checks `typeof Component === "function"` and rejects React.memo objects directly.
    expect(typeof DecisionRow).toBe("function");

    const wrapped = DecisionRow({
      agentId: "agent-1",
      item: {
        type: "plugin",
        kind: "mux-decision",
        version: 1,
        data: { kind: "tool", outcome: "approved", source: "paseo", title: "", at: "2026-11-12T13:10:00.000Z" },
      },
      theme: darkTheme,
      timestamp: new Date(NOW),
      host: { id: "local", label: "Local" },
      layout: { compact: true, platform: "ios" },
    });
    expect(wrapped.type.$$typeof).toBe(Symbol.for("react.memo"));

    const singleLine = await renderDecisionRow({
      kind: "tool",
      outcome: "approved",
      source: "paseo",
      title: "",
      at: "2026-11-12T13:10:00.000Z",
    });
    // Short/empty content renders as a non-button View with the same 44pt minimum height.
    expect(singleLine.type).toBe("View");
    expect(singleLine.props?.style).toMatchObject({ minHeight: 44, justifyContent: "center" });
    expect(singleLine.props?.accessibilityRole).toBeUndefined();
    expect(singleLine.props?.accessibilityHint).toBeUndefined();
    expect(singleLine.props?.accessibilityState).toBeUndefined();

    resetHooks();
    const longLine = await renderDecisionRow({
      kind: "tool",
      outcome: "approved",
      source: "paseo",
      title: "x".repeat(141),
      at: "2026-11-12T13:10:00.000Z",
    });
    expect(longLine.type).toBe("Pressable");
    const longStyles = (longLine.props!.style as (s: { pressed: boolean }) => Array<Record<string, unknown>>)({ pressed: false });
    expect(longStyles[0]).toMatchObject({ minHeight: 44, justifyContent: "center" });
  });

  it("applies semantic palette colors, Lucide outcome icon, and formatted data.at time per outcome", async () => {
    const palette = derivePalette(DARK_COLORS);
    const base = { kind: "tool" as const, source: "paseo" as const, title: "Allow tool: bash", at: "2026-11-12T13:10:00.000Z" };

    const approvedTree = await renderDecisionRow({ ...base, outcome: "approved" });
    expect(approvedTree.type).toBe("View");
    expect(approvedTree.props?.style).toMatchObject({ borderLeftColor: palette.statusSuccess, borderLeftWidth: 3 });
    const approvedIcons = collectElements(approvedTree, (el) => el.type === "Icon");
    expect(approvedIcons).toHaveLength(1);
    expect(approvedIcons[0]!.props).toEqual({ name: "CircleCheck", size: 14, color: palette.statusSuccess });
    const approvedIconWrappers = collectElements(
      approvedTree,
      (el) => el.type === "View" && collectElements(el.props?.children, (c) => c.type === "Icon").length === 1 && el.props?.accessibilityElementsHidden === true,
    );
    expect(approvedIconWrappers).toHaveLength(1);
    expect(approvedIconWrappers[0]!.props).toMatchObject({
      accessibilityElementsHidden: true,
      importantForAccessibility: "no",
    });
    const approvedTexts = collectElements(approvedTree, (el) => el.type === "Text");
    expect(approvedTexts.map(textContent)).toContain("Approved");
    const approvedTitle = approvedTexts.find((el) => textContent(el) === "Allow tool: bash")!;
    expect(approvedTitle).toBeDefined();
    // Short content without optionLabel is unclamped and directly selectable without requiring an expand tap.
    expect(approvedTitle.props?.numberOfLines).toBeUndefined();
    expect(approvedTitle.props?.selectable).toBe(true);
    // A formatted clock time (HH:mm or date + HH:mm depending on local TZ) is rendered.
    const timeText = formatDecisionTime(base.at, new Date(NOW), NOW)!;
    expect(approvedTexts.map(textContent)).toContain(timeText);
    // Short title omits "Details ▸".
    expect(approvedTexts.map(textContent)).not.toContain("Details ▸");

    resetHooks();
    const deniedTree = await renderDecisionRow({ ...base, outcome: "denied" });
    expect(deniedTree.type).toBe("View");
    expect(deniedTree.props?.style).toMatchObject({ borderLeftColor: palette.statusDanger });
    expect(collectElements(deniedTree, (el) => el.type === "Icon")[0]!.props).toEqual({
      name: "CircleX",
      size: 14,
      color: palette.statusDanger,
    });

    resetHooks();
    const withdrawnTree = await renderDecisionRow({
      ...base,
      outcome: "withdrawn",
      source: "system",
      note: "Card withdrawn: dialog changed",
    });
    expect(withdrawnTree.type).toBe("View");
    expect(withdrawnTree.props?.style).toMatchObject({ borderLeftColor: palette.statusWarning });
    expect(collectElements(withdrawnTree, (el) => el.type === "Icon")[0]!.props).toEqual({
      name: "CircleAlert",
      size: 14,
      color: palette.statusWarning,
    });
    const withdrawnTexts = collectElements(withdrawnTree, (el) => el.type === "Text").map(textContent);
    // Withdrawn note is already shown in the summary; must not be duplicated below.
    expect(withdrawnTexts.filter((t) => t === "Card withdrawn: dialog changed")).toHaveLength(1);

    resetHooks();
    const chatTree = await renderDecisionRow({ ...base, kind: "question", outcome: "chat" }, { theme: lightTheme });
    expect(chatTree.type).toBe("View");
    expect(chatTree.props?.style).toMatchObject({ borderLeftColor: LIGHT_COLORS.border });
    expect(collectElements(chatTree, (el) => el.type === "Icon")[0]!.props).toEqual({
      name: "CornerDownLeft",
      size: 14,
      color: LIGHT_COLORS.foregroundMuted,
    });
  });

  it("clamps multi-line titles to 1 line when collapsed and toggles full selectable content via Details ▸ / Hide ▾", async () => {
    const longTitle = "Run command:\nline 2\nline 3";
    const data: DecisionRowData = {
      kind: "tool",
      outcome: "approved",
      source: "terminal",
      title: longTitle,
      at: "2026-11-12T13:10:00.000Z",
    };

    const collapsed = await renderDecisionRow(data);
    expect(collapsed.type).toBe("Pressable");
    expect(collapsed.props).toMatchObject({
      accessibilityRole: "button",
      accessibilityState: { expanded: false },
      "aria-expanded": false,
    });
    const collapsedTexts = collectElements(collapsed, (el) => el.type === "Text");
    const collapsedTitle = collapsedTexts.find((el) => textContent(el) === longTitle)!;
    expect(collapsedTitle.props?.numberOfLines).toBe(COLLAPSED_TITLE_LINES);
    expect(collapsedTitle.props?.selectable).toBe(false);
    expect(collapsedTexts.map(textContent)).toContain("Details ▸");

    // Tap the row to expand.
    (collapsed.props!.onPress as () => void)();
    const expanded = await renderDecisionRow(data);
    expect(expanded.props).toMatchObject({
      accessibilityRole: "button",
      accessibilityState: { expanded: true },
      "aria-expanded": true,
    });
    const expandedTexts = collectElements(expanded, (el) => el.type === "Text");
    const expandedTitle = expandedTexts.find((el) => textContent(el) === longTitle)!;
    expect(expandedTitle.props?.numberOfLines).toBeUndefined();
    expect(expandedTitle.props?.selectable).toBe(true);
    expect(expandedTexts.map(textContent)).toContain("Hide ▾");

    // Tap again to collapse.
    (expanded.props!.onPress as () => void)();
    const collapsedAgain = await renderDecisionRow(data);
    const collapsedAgainTitle = collectElements(collapsedAgain, (el) => el.type === "Text").find((el) => textContent(el) === longTitle)!;
    expect(collapsedAgainTitle.props?.numberOfLines).toBe(COLLAPSED_TITLE_LINES);
  });

  it("falls back to item timestamp when data.at is invalid and renders non-withdrawn notes", async () => {
    const fallbackTs = new Date("2026-11-12T09:05:00.000Z");
    const data: DecisionRowData = {
      kind: "tool",
      outcome: "timed_out",
      source: "system",
      title: "Allow tool: edit",
      agentLabel: "Claude Code",
      note: "Auto-selected default",
      at: "invalid-iso",
    };
    const tree = await renderDecisionRow(data, { timestamp: fallbackTs });
    const textNodes = collectElements(tree, (el) => el.type === "Text");
    const texts = textNodes.map(textContent);
    expect(texts).toContain(formatDecisionTime(null, fallbackTs, NOW)!);
    const noteNode = textNodes.find((el) => textContent(el) === "Auto-selected default")!;
    expect(noteNode).toBeDefined();
    expect(noteNode.props?.selectable).toBe(true);
  });

  it("renders compact 2-line event rows with inline scope pill + command target and tucks CLI option rules into the expandable Details drawer", async () => {
    const base: DecisionRowData = {
      kind: "tool",
      outcome: "approved",
      source: "paseo",
      title: "Claude Code: Do you want to proceed?",
      agentLabel: "Claude Code",
      at: "2026-11-12T13:10:00.000Z",
    };

    const withoutOption = await renderDecisionRow(base);
    expect(withoutOption.type).toBe("View");
    expect(withoutOption.props?.accessibilityRole).toBeUndefined();
    expect(withoutOption.props?.accessibilityHint).toBeUndefined();
    expect(withoutOption.props?.accessibilityState).toBeUndefined();
    const withoutTexts = collectElements(withoutOption, (el) => el.type === "Text").map(textContent);
    expect(withoutTexts).not.toContain("Details ▸");
    expect(String(withoutOption.props?.accessibilityLabel)).not.toContain("Allow once");

    resetHooks();
    const sessionCommandRow: DecisionRowData = {
      kind: "tool",
      outcome: "approved",
      source: "paseo",
      title: "Antigravity: Requesting permission for: date -u",
      agentLabel: "Antigravity",
      optionLabel: "Yes, and always allow in this conversation for commands that start with 'date'",
      optionScope: "session",
      transport: "screen",
      at: "2026-11-12T13:10:00.000Z",
    };
    const collapsed = await renderDecisionRow(sessionCommandRow);
    expect(collapsed.type).toBe("Pressable");
    const collapsedTexts = collectElements(collapsed, (el) => el.type === "Text").map(textContent);
    expect(collapsedTexts).toContain("Approved");
    expect(collapsedTexts).toContain("Session");
    expect(collapsedTexts).toContain("Antigravity · via screen");
    expect(collapsedTexts).toContain("$ date -u");
    expect(collapsedTexts).toContain("Details ▸");
    expect(collapsedTexts.some((t) => t.startsWith("Rule:"))).toBe(false);
    expect(String(collapsed.props?.accessibilityLabel)).toContain(
      "Yes, and always allow in this conversation for commands that start with 'date' (Session)",
    );

    // Expanding reveals the verbatim CLI rule and delivery source drawer.
    (collapsed.props!.onPress as () => void)();
    const expanded = await renderDecisionRow(sessionCommandRow);
    const expandedTexts = collectElements(expanded, (el) => el.type === "Text");
    const expandedStrings = expandedTexts.map(textContent);
    expect(expandedStrings).toContain("Hide ▾");
    const ruleNode = expandedTexts.find(
      (el) => textContent(el) === "Rule: Yes, and always allow in this conversation for commands that start with 'date'",
    );
    expect(ruleNode).toBeDefined();
    expect(ruleNode!.props?.selectable).toBe(true);
    expect(expandedStrings).toContain("Source: Paseo (via screen keystroke)");

    // Collapsing hides the drawer again.
    (expanded.props!.onPress as () => void)();
    const collapsedAgain = await renderDecisionRow(sessionCommandRow);
    expect(collectElements(collapsedAgain, (el) => el.type === "Text").map(textContent)).not.toContain(
      "Rule: Yes, and always allow in this conversation for commands that start with 'date'",
    );
  });

  it("shows Persistent scope badge inline and keeps scope-only rows without optionLabel non-interactive", async () => {
    const scopeOnly = await renderDecisionRow({
      kind: "tool",
      outcome: "approved",
      source: "terminal",
      title: "Codex: Would you like to run the following command?",
      agentLabel: "Codex",
      optionScope: "persistent",
      at: "2026-11-12T13:10:00.000Z",
    });
    expect(scopeOnly.type).toBe("View");
    const texts = collectElements(scopeOnly, (el) => el.type === "Text").map(textContent);
    expect(texts).toContain("Approved in terminal");
    expect(texts).toContain("Persistent");
    expect(texts).not.toContain("Details ▸");
    expect(String(scopeOnly.props?.accessibilityLabel)).toContain("Persistent");
  });

  it("applies desktop hover highlight and keyboard focus ring alongside pressed feedback on expandable rows", async () => {
    const darkPalette = derivePalette(DARK_COLORS);
    const row = await renderDecisionRow({
      kind: "tool",
      outcome: "approved",
      source: "paseo",
      title: "Run command:\nline 2\nline 3\nline 4\nline 5",
      at: "2026-11-12T13:10:00.000Z",
    });
    expect(row.type).toBe("Pressable");
    expect(row.props).toMatchObject({
      accessibilityRole: "button",
      accessibilityHint: "Expand full approval details",
      accessibilityState: { expanded: false },
    });
    const styleFn = row.props!.style as (state: { pressed: boolean; hovered?: boolean; focused?: boolean }) => unknown[];
    const flatten = (entries: unknown[]) =>
      Object.assign({}, ...entries.filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === "object"));

    const idle = flatten(styleFn({ pressed: false, hovered: false, focused: false }));
    expect(idle.backgroundColor).toBeUndefined();
    expect(idle.outlineWidth).toBeUndefined();

    const hovered = flatten(styleFn({ pressed: false, hovered: true, focused: false }));
    expect(hovered).toMatchObject({ backgroundColor: darkPalette.hoverSurface });

    const focused = flatten(styleFn({ pressed: false, hovered: false, focused: true }));
    expect(focused).toMatchObject({
      outlineWidth: 2,
      outlineStyle: "solid",
      outlineColor: darkPalette.borderFocus,
      outlineOffset: -2,
    });

    const pressed = flatten(styleFn({ pressed: true, hovered: true, focused: false }));
    expect(pressed).toMatchObject({ opacity: 0.8 });
    expect(pressed.backgroundColor).toBeUndefined();
  });

  it("renders every transport × confirmation × outcome combination with accurate badges, tones, and decorative hidden icons", async () => {
    const palette = derivePalette(DARK_COLORS);
    const transports: ReadonlyArray<ApprovalTransport | undefined> = [undefined, "hook", "screen", "companion"];
    const confirmations: ReadonlyArray<DecisionConfirmation | undefined> = [
      undefined,
      "pending",
      "confirmed",
      "unconfirmed",
      "contradicted",
    ];
    const timeText = formatDecisionTime("2026-11-12T13:10:00.000Z", new Date(NOW), NOW)!;

    for (const transport of transports) {
      for (const confirmation of confirmations) {
        for (const outcome of ["approved", "denied"] as const) {
          resetHooks();
          const data: DecisionRowData = {
            kind: "tool",
            outcome,
            source: "paseo",
            title: "Claude Code: Allow Bash",
            agentLabel: "Claude Code",
            ...(transport ? { transport } : {}),
            ...(confirmation ? { confirmation } : {}),
            at: "2026-11-12T13:10:00.000Z",
          };
          const tree = await renderDecisionRow(data);
          const icons = collectElements(tree, (el) => el.type === "Icon");
          const texts = collectElements(tree, (el) => el.type === "Text").map(textContent);
          const transportBadge = decisionTransportBadge(data);
          const confirmationBadge = decisionConfirmationBadge(data);
          // Transport is rendered as quiet inline metadata text (no separate icon pill),
          // so only the outcome icon + optional confirmation badge icon appear.
          const expectedBadgeIconCount = confirmationBadge?.icon ? 1 : 0;

          expect(icons).toHaveLength(1 + expectedBadgeIconCount);
          const hiddenIconWrappers = collectElements(
            tree,
            (el) =>
              el.type === "View" &&
              collectElements(el.props?.children, (c) => c.type === "Icon").length === 1 &&
              el.props?.accessibilityElementsHidden === true &&
              el.props?.importantForAccessibility === "no",
          );
          expect(hiddenIconWrappers).toHaveLength(1 + expectedBadgeIconCount);

          const expectedPres = decisionPresentation(outcome, confirmation);
          expect(icons[0]!.props?.name).toBe(expectedPres.icon);

          if (confirmation === "pending") {
            expect(icons[0]!.props?.name).toBe("Clock");
            expect(icons[0]!.props?.name).not.toBe("CircleCheck");
            expect(icons[0]!.props?.color).not.toBe(palette.statusSuccess);
            expect(texts[0]).not.toContain("Approved");
            expect(texts).toContain("Awaiting confirmation");
          } else if (confirmation === "unconfirmed") {
            expect(icons[0]!.props?.name).toBe("CircleHelp");
            expect(icons[0]!.props?.name).not.toBe("CircleCheck");
            expect(icons[0]!.props?.color).toBe(palette.statusWarning);
            expect(texts[0]).not.toContain("Approved");
            expect(texts).toContain("Unconfirmed");
          } else if (confirmation === "contradicted") {
            expect(icons[0]!.props?.name).toBe("TriangleAlert");
            expect(icons[0]!.props?.color).toBe(palette.statusDanger);
            expect(texts).toContain("Not applied");
          } else if (confirmation === "confirmed") {
            expect(texts).toContain("Confirmed");
          }

          if (transportBadge) {
            expect(texts.some((t) => t.includes(transportBadge.label))).toBe(true);
          }

          expect(tree.props?.accessibilityLabel).toBe(
            buildDecisionAccessibilityLabel({
              summary: describeDecision(data),
              transportBadge,
              confirmationBadge,
              timeText,
              title: data.title,
              optionText: null,
            }),
          );
        }
      }
    }
  });

  it("renders prominent danger surface, bold summary, Not applied pill, and WCAG AA contrast for contradicted rows in dark and light themes", async () => {
    for (const [theme, colors] of [
      [darkTheme, DARK_COLORS],
      [lightTheme, LIGHT_COLORS],
    ] as const) {
      resetHooks();
      const palette = derivePalette(colors);
      const data: DecisionRowData = {
        kind: "tool",
        outcome: "approved",
        source: "paseo",
        title: "Claude Code: Allow Bash",
        optionLabel: "Yes",
        optionScope: "once",
        note: "Terminal prompt won the race",
        agentLabel: "Claude Code",
        transport: "hook",
        confirmation: "contradicted",
        at: "2026-11-12T13:10:00.000Z",
      };
      const tree = await renderDecisionRow(data, { theme });
      const resolvedStyle =
        typeof tree.props?.style === "function"
          ? Object.assign(
              {},
              ...(tree.props.style as (s: { pressed: boolean }) => unknown[])({ pressed: false }).filter(
                (e): e is Record<string, unknown> => Boolean(e) && typeof e === "object",
              ),
            )
          : tree.props?.style;

      expect(resolvedStyle).toMatchObject({
        backgroundColor: palette.dangerTint,
        borderRadius: 6,
        borderLeftWidth: 3,
        borderLeftColor: palette.statusDanger,
      });

      const icons = collectElements(tree, (el) => el.type === "Icon");
      expect(icons[0]!.props).toEqual({ name: "TriangleAlert", size: 14, color: palette.statusDanger });

      const textNodes = collectElements(tree, (el) => el.type === "Text");
      const summaryNode = textNodes.find((el) => textContent(el) === "The terminal answered first; Paseo's choice was not applied")!;
      expect(summaryNode).toBeDefined();
      expect(summaryNode.props?.style).toMatchObject({ color: palette.statusDanger, fontWeight: "600" });

      const notAppliedPill = collectElements(
        tree,
        (el) =>
          el.type === "View" &&
          collectElements(el.props?.children, (c) => c.type === "Text" && textContent(c) === "Not applied").length === 1 &&
          (el.props?.style as Record<string, unknown> | undefined)?.borderRadius === 9999,
      );
      expect(notAppliedPill).toHaveLength(1);
      expect(notAppliedPill[0]!.props?.style).toMatchObject({
        backgroundColor: palette.dangerTint,
        borderColor: palette.statusDanger,
      });

      const targetNode = textNodes.find((el) => textContent(el) === "Allow Bash")!;
      const noteNode = textNodes.find((el) => textContent(el) === "Terminal prompt won the race")!;
      const timeText = formatDecisionTime(data.at, new Date(NOW), NOW)!;
      const timeNode = textNodes.find((el) => textContent(el) === timeText)!;
      for (const secondary of [targetNode, noteNode, timeNode]) {
        expect(secondary.props?.style).toMatchObject({ color: colors.foreground });
      }

      const parsedTint = parseColor(palette.dangerTint)!;
      for (const baseSurface of [colors.surface0, colors.surface1]) {
        const compositedBg = compositeOver(palette.statusDanger, parsedTint.alpha, baseSurface);
        expect(contrastRatio(palette.statusDanger, compositedBg)!).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(colors.foreground, compositedBg)!).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("preserves identical legacy row rendering with zero extra badges and hides transport badges on terminal/system rows", async () => {
    const legacy: DecisionRowData = {
      kind: "tool",
      outcome: "approved",
      source: "paseo",
      title: "Allow tool: bash",
      at: "2026-11-12T13:10:00.000Z",
    };
    const legacyTree = await renderDecisionRow(legacy);
    const timeText = formatDecisionTime(legacy.at, new Date(NOW), NOW)!;
    expect(collectElements(legacyTree, (el) => el.type === "Icon")).toHaveLength(1);
    expect(collectElements(legacyTree, (el) => el.type === "Text").map(textContent)).toEqual([
      "Approved",
      timeText,
      "Allow tool: bash",
    ]);
    expect(legacyTree.props?.accessibilityLabel).toBe(`Approved in Paseo, ${timeText}, Allow tool: bash`);
    expect((legacyTree.props?.style as Record<string, unknown> | undefined)?.backgroundColor).toBeUndefined();

    for (const source of ["terminal", "system"] as const) {
      resetHooks();
      const nonPaseoTree = await renderDecisionRow({
        kind: "tool",
        outcome: "approved",
        source,
        transport: "hook",
        title: "Allow tool: bash",
        agentLabel: "Claude Code",
        at: "2026-11-12T13:10:00.000Z",
      });
      expect(collectElements(nonPaseoTree, (el) => el.type === "Icon")).toHaveLength(1);
      expect(collectElements(nonPaseoTree, (el) => el.type === "Text").map(textContent).some((t) => t.includes("via hook"))).toBe(false);
    }
  });
});
