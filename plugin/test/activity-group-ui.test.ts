import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  ACTIVITY_GROUP_KIND,
  ACTIVITY_GROUP_VERSION,
  ActivityGroupDataSchema,
  formatActivityActionCounts,
  formatActivityDuration,
  summarizeActivityGroup,
  type ActivityGroupCounts,
  type ActivityGroupData,
  type ActivityStep,
  type ActivityStepKind,
} from "../shared/activity-group.js";
import { muxSettings } from "../shared/settings.js";
import { derivePalette, type ThemeColors } from "../client/ui/theme-colors.js";

// Controllable hook state so we can render ActivityGroupRow and exercise tap-to-expand without a DOM.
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
    useCallback: <T,>(fn: T) => fn,
  };
});

vi.mock("react-native", () => ({
  Platform: {
    OS: "ios",
    select: <T,>(spec: { ios?: T; default?: T }) => spec.ios ?? spec.default,
  },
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

function zeroCounts(overrides: Partial<ActivityGroupCounts> = {}): ActivityGroupCounts {
  return {
    thinking: 0,
    command: 0,
    read: 0,
    search: 0,
    fetch: 0,
    tool: 0,
    failed: 0,
    ...overrides,
  };
}

function makeStep(id: string, overrides: Partial<ActivityStep> = {}): ActivityStep {
  return {
    id,
    kind: "command",
    status: "completed",
    label: `step ${id}`,
    ...overrides,
  };
}

interface ActivityGroupRowModule {
  OMISSION_HEAD_COUNT: number;
  stepKindIcon: (kind: ActivityStepKind) => string;
  stepStatusTone: (step: Pick<ActivityStep, "status" | "error">) => string;
  groupIndicator: (status: ActivityGroupData["status"], expanded: boolean) => { icon: string; tone: string };
  hasExpandableDetail: (step: Pick<ActivityStep, "subtitle" | "detail" | "error">) => boolean;
  formatStepExitCode: (exitCode: number | null | undefined) => string | null;
  splitStepsForOmissionNotice: (
    steps: readonly ActivityStep[],
    omittedSteps?: number,
  ) => { head: readonly ActivityStep[]; omitted: number; tail: readonly ActivityStep[] };
  formatOmittedStepsLabel: (omitted: number) => string;
  ActivityGroupRow: (props: Record<string, unknown>) => {
    type: { $$typeof?: symbol; type: (props: Record<string, unknown>) => ElementNode };
    props: Record<string, unknown>;
  };
}

async function loadActivityGroupRowModule(): Promise<ActivityGroupRowModule> {
  // Computed specifier: keep react-native ambient types out of server tsconfig.json.
  const modPath = "../client/activity-group-row.js";
  return (await import(modPath)) as ActivityGroupRowModule;
}

describe("activity-group shared formatting & summary helpers", () => {
  it("formats elapsed durations cleanly across edge cases, seconds, minutes, and hours", () => {
    expect(formatActivityDuration(undefined)).toBeNull();
    expect(formatActivityDuration(Number.NaN)).toBeNull();
    expect(formatActivityDuration(Number.POSITIVE_INFINITY)).toBeNull();
    expect(formatActivityDuration(0)).toBeNull();
    expect(formatActivityDuration(999)).toBeNull();
    expect(formatActivityDuration(1_000)).toBe("1s");
    expect(formatActivityDuration(12_400)).toBe("12s");
    expect(formatActivityDuration(60_000)).toBe("1m");
    expect(formatActivityDuration(353_000)).toBe("5m 53s");
    expect(formatActivityDuration(3_600_000)).toBe("1h");
    expect(formatActivityDuration(3_720_000)).toBe("1h 2m");
  });

  it("formats action counts with proper singular/plural forms and excludes thinking", () => {
    expect(formatActivityActionCounts(zeroCounts({ thinking: 5 }))).toBe("");
    expect(
      formatActivityActionCounts(
        zeroCounts({ command: 1, read: 1, search: 1, fetch: 1, tool: 1 }),
      ),
    ).toBe("1 command, 1 read, 1 search, 1 fetch, 1 action");
    expect(
      formatActivityActionCounts(
        zeroCounts({ command: 27, read: 2, search: 3, fetch: 2, tool: 4 }),
      ),
    ).toBe("27 commands, 2 reads, 3 searches, 2 fetches, 4 actions");
  });

  it("summarizes running, completed, failed, thinking-only, small-command, and large-mixed groups", () => {
    // Running thinking-only
    expect(
      summarizeActivityGroup({
        status: "running",
        counts: zeroCounts({ thinking: 1 }),
        durationMs: 4_000,
        latestLabel: "Planning refactor",
        steps: [],
      }),
    ).toEqual({
      primary: "Thinking · 4s",
      secondary: "Planning refactor",
    });

    // Running working with actions + failures
    expect(
      summarizeActivityGroup({
        status: "running",
        counts: zeroCounts({ thinking: 2, command: 7, read: 1, failed: 1 }),
        durationMs: 12_000,
        latestLabel: "npm test",
        steps: [],
      }),
    ).toEqual({
      primary: "Working · 12s · 7 commands, 1 read",
      secondary: "npm test",
      failedText: "1 failed",
    });

    // Completed thinking-only (single and multiple blocks without duration)
    expect(
      summarizeActivityGroup({
        status: "completed",
        counts: zeroCounts({ thinking: 1 }),
        latestLabel: "Checked edge cases",
        steps: [],
      }),
    ).toEqual({
      primary: "Thought",
      secondary: "Checked edge cases",
    });
    expect(
      summarizeActivityGroup({
        status: "completed",
        counts: zeroCounts({ thinking: 3 }),
        steps: [],
      }),
    ).toEqual({
      primary: "Thought (3 blocks)",
    });

    // Completed small command group (shows trailing secondary hint)
    expect(
      summarizeActivityGroup({
        status: "completed",
        counts: zeroCounts({ command: 2 }),
        durationMs: 3_000,
        latestLabel: "npm test",
        steps: [],
      }),
    ).toEqual({
      primary: "2 commands · 3s",
      secondary: "npm test",
    });

    // Completed large mixed group with failure (hides trailing secondary, shows failedText)
    expect(
      summarizeActivityGroup({
        status: "failed",
        counts: zeroCounts({ thinking: 4, command: 27, read: 2, failed: 2 }),
        durationMs: 353_000,
        latestLabel: "vitest run",
        steps: [],
      }),
    ).toEqual({
      primary: "Thought 5m 53s · 27 commands, 2 reads",
      failedText: "2 failed",
    });

    // Empty fallback
    expect(
      summarizeActivityGroup({
        status: "completed",
        counts: zeroCounts(),
        steps: [],
      }),
    ).toEqual({
      primary: "Activity",
    });
  });
});

describe("ActivityGroupDataSchema and muxSettings compactTimeline", () => {
  it("parses valid payloads and rejects invalid payloads", () => {
    const valid = ActivityGroupDataSchema.safeParse({
      status: "failed",
      counts: zeroCounts({ thinking: 1, command: 2, failed: 1 }),
      durationMs: 15_000,
      latestLabel: "npm test",
      omittedSteps: 3,
      steps: [
        {
          id: "s1",
          kind: "command",
          status: "failed",
          label: "npm test",
          subtitle: "npm test -- --run",
          detail: "FAIL test/a.test.ts",
          error: "Command exited with code 1",
          exitCode: 1,
        },
        {
          id: "s2",
          kind: "thinking",
          status: "completed",
          label: "Investigating failure",
          exitCode: null,
        },
      ],
    });
    expect(valid.success).toBe(true);

    // Invalid status
    expect(
      ActivityGroupDataSchema.safeParse({
        status: "pending",
        counts: zeroCounts(),
        steps: [],
      }).success,
    ).toBe(false);

    // Negative count
    expect(
      ActivityGroupDataSchema.safeParse({
        status: "completed",
        counts: zeroCounts({ command: -1 }),
        steps: [],
      }).success,
    ).toBe(false);

    // Invalid step kind
    expect(
      ActivityGroupDataSchema.safeParse({
        status: "completed",
        counts: zeroCounts(),
        steps: [{ id: "1", kind: "edit", status: "completed", label: "file.ts" }],
      }).success,
    ).toBe(false);

    // Missing steps
    expect(
      ActivityGroupDataSchema.safeParse({
        status: "completed",
        counts: zeroCounts(),
      }).success,
    ).toBe(false);
  });

  it("defaults muxSettings compactTimeline to true and accepts false", () => {
    expect(muxSettings.schema.parse({}).compactTimeline).toBe(true);
    expect(muxSettings.schema.parse({ compactTimeline: false }).compactTimeline).toBe(false);
    expect(muxSettings.schema.parse({ compactTimeline: true }).compactTimeline).toBe(true);
  });
});

describe("ActivityGroupRow pure helpers & component contract", () => {
  beforeEach(() => {
    resetHooks();
  });

  it("exports ActivityGroupRow as a plain function wrapping React.memo (Paseo plugin loader invariant)", async () => {
    const { ActivityGroupRow } = await loadActivityGroupRowModule();
    expect(typeof ActivityGroupRow).toBe("function");

    const wrapped = ActivityGroupRow({
      agentId: "agent-1",
      item: {
        type: "plugin",
        kind: ACTIVITY_GROUP_KIND,
        version: ACTIVITY_GROUP_VERSION,
        data: {
          status: "completed",
          counts: zeroCounts({ command: 1 }),
          steps: [makeStep("1")],
        },
      },
      theme: darkTheme,
      timestamp: new Date(),
      host: { id: "local", label: "Local" },
      layout: { compact: true, platform: "ios" },
    });
    expect(wrapped.type.$$typeof).toBe(Symbol.for("react.memo"));
  });

  it("maps step kinds, status tones, group indicators, expandable checks, exit codes, and omission splits", async () => {
    const mod = await loadActivityGroupRowModule();

    // Every step kind has a distinct PascalCase Lucide icon name
    const kinds: ActivityStepKind[] = ["thinking", "command", "read", "search", "fetch", "tool"];
    const icons = kinds.map((k) => mod.stepKindIcon(k));
    expect(new Set(icons).size).toBe(kinds.length);
    expect(icons).toEqual(["LoaderCircle", "Terminal", "FileText", "Search", "Globe", "Wrench"]);

    // Status tones
    expect(mod.stepStatusTone({ status: "running" })).toBe("accent");
    expect(mod.stepStatusTone({ status: "completed" })).toBe("muted");
    expect(mod.stepStatusTone({ status: "canceled" })).toBe("warning");
    expect(mod.stepStatusTone({ status: "failed" })).toBe("danger");
    expect(mod.stepStatusTone({ status: "completed", error: "Timed out" })).toBe("danger");

    // Group indicators
    expect(mod.groupIndicator("running", false)).toEqual({ icon: "LoaderCircle", tone: "accent" });
    expect(mod.groupIndicator("running", true)).toEqual({ icon: "ChevronDown", tone: "accent" });
    expect(mod.groupIndicator("failed", false)).toEqual({ icon: "ChevronRight", tone: "danger" });
    expect(mod.groupIndicator("failed", true)).toEqual({ icon: "ChevronDown", tone: "danger" });
    expect(mod.groupIndicator("completed", false)).toEqual({ icon: "ChevronRight", tone: "muted" });
    expect(mod.groupIndicator("completed", true)).toEqual({ icon: "ChevronDown", tone: "muted" });

    // Expandable detail detection
    expect(mod.hasExpandableDetail({})).toBe(false);
    expect(mod.hasExpandableDetail({ subtitle: "   ", detail: "", error: undefined })).toBe(false);
    expect(mod.hasExpandableDetail({ subtitle: "lines 1-40" })).toBe(true);
    expect(mod.hasExpandableDetail({ detail: "output" })).toBe(true);
    expect(mod.hasExpandableDetail({ error: "boom" })).toBe(true);

    // Exit codes
    expect(mod.formatStepExitCode(undefined)).toBeNull();
    expect(mod.formatStepExitCode(null)).toBeNull();
    expect(mod.formatStepExitCode(0)).toBeNull();
    expect(mod.formatStepExitCode(1)).toBe("exit 1");
    expect(mod.formatStepExitCode(137)).toBe("exit 137");

    // Omission split matches keep-first-5-and-last-N truncation
    const steps = Array.from({ length: 8 }, (_, i) => makeStep(`s${i + 1}`));
    expect(mod.splitStepsForOmissionNotice(steps)).toEqual({ head: steps, omitted: 0, tail: [] });
    expect(mod.splitStepsForOmissionNotice(steps, 0)).toEqual({ head: steps, omitted: 0, tail: [] });
    const split = mod.splitStepsForOmissionNotice(steps, 12);
    expect(split.head.map((s) => s.id)).toEqual(["s1", "s2", "s3", "s4", "s5"]);
    expect(split.omitted).toBe(12);
    expect(split.tail.map((s) => s.id)).toEqual(["s6", "s7", "s8"]);
    expect(mod.OMISSION_HEAD_COUNT).toBe(5);

    // Short list with omittedSteps still preserves notice
    const shortSteps = steps.slice(0, 3);
    expect(mod.splitStepsForOmissionNotice(shortSteps, 1)).toEqual({
      head: shortSteps,
      omitted: 1,
      tail: [],
    });
    expect(mod.formatOmittedStepsLabel(1)).toBe("… 1 earlier step omitted");
    expect(mod.formatOmittedStepsLabel(12)).toBe("… 12 earlier steps omitted");
  });

  it("renders collapsed summary by default, expands steps with omission notice, and toggles per-step detail", async () => {
    const mod = await loadActivityGroupRowModule();

    const renderRow = (data: ActivityGroupData, theme: PluginTheme = darkTheme): ElementNode => {
      stateCursor = 0;
      const wrapped = mod.ActivityGroupRow({
        agentId: "agent-1",
        item: { type: "plugin", kind: ACTIVITY_GROUP_KIND, version: ACTIVITY_GROUP_VERSION, data },
        theme,
        timestamp: new Date(),
        host: { id: "local", label: "Local" },
        layout: { compact: false, platform: "web" },
      });
      return wrapped.type.type(wrapped.props);
    };

    const steps: ActivityStep[] = [
      makeStep("s1", { kind: "thinking", label: "Check files" }),
      makeStep("s2", { kind: "read", label: "plugin/shared/settings.ts" }),
      makeStep("s3", { kind: "search", label: "compactTimeline" }),
      makeStep("s4", { kind: "fetch", label: "https://example.com" }),
      makeStep("s5", { kind: "tool", label: "List directory" }),
      makeStep("s6", {
        kind: "command",
        status: "failed",
        label: "Run tests",
        subtitle: "npx vitest run",
        error: "1 test failed",
        detail: "AssertionError: expected true to be false",
        exitCode: 1,
      }),
    ];

    const data: ActivityGroupData = {
      status: "failed",
      counts: zeroCounts({ thinking: 1, command: 1, read: 1, search: 1, fetch: 1, tool: 1, failed: 1 }),
      durationMs: 12_000,
      latestLabel: "Run tests",
      omittedSteps: 4,
      steps,
    };

    // Collapsed by default: shows primary + failedText + ChevronRight Lucide Icon, hides steps and omission notice.
    const collapsed = renderRow(data);
    const headerButton = collectElements(collapsed, (el) => el.type === "Pressable")[0]!;
    expect(headerButton.props).toMatchObject({
      accessibilityRole: "button",
      accessibilityState: { expanded: false },
      "aria-expanded": false,
    });
    const collapsedIcons = collectElements(collapsed, (el) => el.type === "Icon");
    expect(collapsedIcons.map((el) => el.props?.name)).toEqual(["ChevronRight"]);
    const collapsedTexts = collectElements(collapsed, (el) => el.type === "Text").map(textContent);
    expect(collapsedTexts).toContain("Thought 12s · 1 command, 1 read, 1 search, 1 fetch, 1 action");
    expect(collapsedTexts).toContain("1 failed");
    expect(collapsedTexts).not.toContain("Run tests");
    expect(collapsedTexts).not.toContain("… 4 earlier steps omitted");

    // Tap header to expand: reveals head steps, omission notice after first 5, and tail failed step with exit code.
    (headerButton.props!.onPress as () => void)();
    const expanded = renderRow(data);
    const expandedHeader = collectElements(expanded, (el) => el.type === "Pressable")[0]!;
    expect(expandedHeader.props?.accessibilityState).toEqual({ expanded: true, disabled: false });
    expect(expandedHeader.props?.["aria-expanded"]).toBe(true);
    const expandedIcons = collectElements(expanded, (el) => el.type === "Icon");
    expect(expandedIcons.map((el) => el.props?.name)).toEqual([
      "ChevronDown",
      "LoaderCircle",
      "FileText",
      "Search",
      "Globe",
      "Wrench",
      "Terminal",
      "ChevronRight",
    ]);

    const expandedTexts = collectElements(expanded, (el) => el.type === "Text").map(textContent);
    const idxS5 = expandedTexts.indexOf("List directory");
    const idxOmitted = expandedTexts.indexOf("… 4 earlier steps omitted");
    const idxS6 = expandedTexts.indexOf("Run tests");
    expect(idxS5).toBeGreaterThan(-1);
    expect(idxOmitted).toBeGreaterThan(idxS5);
    expect(idxS6).toBeGreaterThan(idxOmitted);
    expect(expandedTexts).toContain("exit 1");
    // Per-step details are collapsed initially.
    expect(expandedTexts).not.toContain("npx vitest run");
    expect(expandedTexts).not.toContain("1 test failed");
    expect(expandedTexts).not.toContain("AssertionError: expected true to be false");

    // Only the header + the 1 expandable step (s6) are Pressables (s1-s5 have no detail/subtitle/error).
    const pressables = collectElements(expanded, (el) => el.type === "Pressable");
    expect(pressables).toHaveLength(2);
    const stepButton = pressables[1]!;
    expect(stepButton.props?.accessibilityState).toEqual({ expanded: false });
    expect(stepButton.props?.["aria-expanded"]).toBe(false);

    // Tap step s6 to reveal subtitle, error (in readable statusDanger), and selectable detail.
    (stepButton.props!.onPress as () => void)();
    const stepExpanded = renderRow(data, lightTheme);
    const stepExpandedIcons = collectElements(stepExpanded, (el) => el.type === "Icon");
    expect(stepExpandedIcons.at(-1)?.props?.name).toBe("ChevronDown");
    const lightPalette = derivePalette(LIGHT_COLORS);
    const stepExpandedTexts = collectElements(stepExpanded, (el) => el.type === "Text");
    const textValues = stepExpandedTexts.map(textContent);
    expect(textValues).toContain("npx vitest run");
    expect(textValues).toContain("1 test failed");
    expect(textValues).toContain("AssertionError: expected true to be false");
    const errorNode = stepExpandedTexts.find((el) => textContent(el) === "1 test failed")!;
    expect(errorNode.props?.style).toMatchObject({ color: lightPalette.statusDanger });
    const detailNode = stepExpandedTexts.find(
      (el) => textContent(el) === "AssertionError: expected true to be false",
    )!;
    expect(detailNode.props?.selectable).toBe(true);
  });

  it("applies desktop hover highlight and keyboard focus ring on header and expandable step Pressables, suppressing hover/focus when disabled", async () => {
    const mod = await loadActivityGroupRowModule();
    const darkPalette = derivePalette(DARK_COLORS);
    const renderRow = (data: ActivityGroupData): ElementNode => {
      stateCursor = 0;
      const wrapped = mod.ActivityGroupRow({
        agentId: "agent-1",
        item: { type: "plugin", kind: ACTIVITY_GROUP_KIND, version: ACTIVITY_GROUP_VERSION, data },
        theme: darkTheme,
        timestamp: new Date(),
        host: { id: "local", label: "Local" },
        layout: { compact: false, platform: "web" },
      });
      return wrapped.type.type(wrapped.props);
    };
    const flattenStyle = (entries: unknown): Record<string, unknown> => {
      if (!Array.isArray(entries)) return (entries as Record<string, unknown>) ?? {};
      return Object.assign({}, ...entries.filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === "object"));
    };

    const expandableData: ActivityGroupData = {
      status: "completed",
      counts: zeroCounts({ command: 1 }),
      steps: [makeStep("s1", { detail: "ok" })],
    };
    const collapsed = renderRow(expandableData);
    const header = collectElements(collapsed, (el) => el.type === "Pressable")[0]!;
    const headerStyleFn = header.props!.style as (state: { pressed: boolean; hovered?: boolean; focused?: boolean }) => unknown[];

    expect(flattenStyle(headerStyleFn({ pressed: false, hovered: false, focused: false })).backgroundColor).toBeUndefined();
    expect(flattenStyle(headerStyleFn({ pressed: false, hovered: true, focused: false }))).toMatchObject({
      backgroundColor: darkPalette.hoverSurface,
    });
    expect(flattenStyle(headerStyleFn({ pressed: false, hovered: false, focused: true }))).toMatchObject({
      outlineWidth: 2,
      outlineStyle: "solid",
      outlineColor: darkPalette.borderFocus,
    });
    expect(flattenStyle(headerStyleFn({ pressed: true, hovered: true, focused: false }))).toMatchObject({
      opacity: 0.75,
    });
    expect(flattenStyle(headerStyleFn({ pressed: true, hovered: true, focused: false })).backgroundColor).toBeUndefined();

    // Expand to verify step Pressable hover & focus states too.
    (header.props!.onPress as () => void)();
    const expanded = renderRow(expandableData);
    const stepBtn = collectElements(expanded, (el) => el.type === "Pressable")[1]!;
    const stepStyleFn = stepBtn.props!.style as (state: { pressed: boolean; hovered?: boolean; focused?: boolean }) => unknown[];
    expect(flattenStyle(stepStyleFn({ pressed: false, hovered: true, focused: false }))).toMatchObject({
      backgroundColor: darkPalette.hoverSurface,
    });
    expect(flattenStyle(stepStyleFn({ pressed: false, hovered: false, focused: true }))).toMatchObject({
      outlineWidth: 2,
      outlineStyle: "solid",
      outlineColor: darkPalette.borderFocus,
    });

    // Disabled group (no steps, no omittedSteps): hover and focus styles are suppressed.
    resetHooks();
    const emptyTree = renderRow({ status: "completed", counts: zeroCounts(), steps: [] });
    const disabledHeader = collectElements(emptyTree, (el) => el.type === "Pressable")[0]!;
    expect(disabledHeader.props?.disabled).toBe(true);
    const disabledStyleFn = disabledHeader.props!.style as (state: { pressed: boolean; hovered?: boolean; focused?: boolean }) => unknown[];
    const disabledHoveredFocused = flattenStyle(disabledStyleFn({ pressed: false, hovered: true, focused: true }));
    expect(disabledHoveredFocused.backgroundColor).toBeUndefined();
    expect(disabledHoveredFocused.outlineWidth).toBeUndefined();
  });

  it("raises header and expandable step touch targets to 44pt in compact mode while keeping desktop compact and guarding omitted layout", async () => {
    const mod = await loadActivityGroupRowModule();
    const flattenStyle = (entries: unknown): Record<string, unknown> => {
      if (!Array.isArray(entries)) return (entries as Record<string, unknown>) ?? {};
      return Object.assign({}, ...entries.filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === "object"));
    };
    const renderWithLayout = (
      data: ActivityGroupData,
      layout?: { compact: boolean; platform: string },
    ): ElementNode => {
      stateCursor = 0;
      const wrapped = mod.ActivityGroupRow({
        agentId: "agent-1",
        item: { type: "plugin", kind: ACTIVITY_GROUP_KIND, version: ACTIVITY_GROUP_VERSION, data },
        theme: darkTheme,
        timestamp: new Date(),
        host: { id: "local", label: "Local" },
        ...(layout !== undefined ? { layout } : {}),
      });
      return wrapped.type.type(wrapped.props);
    };

    const data: ActivityGroupData = {
      status: "completed",
      counts: zeroCounts({ command: 1 }),
      steps: [makeStep("s1", { detail: "step output" })],
    };

    // Compact layout: both header and expanded step Pressable have >= 44pt minHeight.
    const compactCollapsed = renderWithLayout(data, { compact: true, platform: "ios" });
    const compactHeader = collectElements(compactCollapsed, (el) => el.type === "Pressable")[0]!;
    const compactHeaderStyle = flattenStyle(
      (compactHeader.props!.style as (s: { pressed: boolean }) => unknown[])({ pressed: false }),
    );
    expect(compactHeaderStyle).toMatchObject({ minHeight: 44, alignItems: "center" });

    (compactHeader.props!.onPress as () => void)();
    const compactExpanded = renderWithLayout(data, { compact: true, platform: "ios" });
    const compactStep = collectElements(compactExpanded, (el) => el.type === "Pressable")[1]!;
    const compactStepStyle = flattenStyle(
      (compactStep.props!.style as (s: { pressed: boolean }) => unknown[])({ pressed: false }),
    );
    expect(compactStepStyle).toMatchObject({ minHeight: 44, justifyContent: "center" });

    // Desktop layout: header stays 32pt and expandable step stays compact without 44pt minHeight.
    resetHooks();
    const desktopCollapsed = renderWithLayout(data, { compact: false, platform: "web" });
    const desktopHeader = collectElements(desktopCollapsed, (el) => el.type === "Pressable")[0]!;
    const desktopHeaderStyle = flattenStyle(
      (desktopHeader.props!.style as (s: { pressed: boolean }) => unknown[])({ pressed: false }),
    );
    expect(desktopHeaderStyle.minHeight).toBe(32);

    (desktopHeader.props!.onPress as () => void)();
    const desktopExpanded = renderWithLayout(data, { compact: false, platform: "web" });
    const desktopStep = collectElements(desktopExpanded, (el) => el.type === "Pressable")[1]!;
    const desktopStepStyle = flattenStyle(
      (desktopStep.props!.style as (s: { pressed: boolean }) => unknown[])({ pressed: false }),
    );
    expect(desktopStepStyle.minHeight).toBeUndefined();

    // Missing layout prop (legacy test mocks): defaults cleanly to non-compact without throwing.
    resetHooks();
    const omittedLayout = renderWithLayout(data, undefined);
    const omittedHeader = collectElements(omittedLayout, (el) => el.type === "Pressable")[0]!;
    const omittedHeaderStyle = flattenStyle(
      (omittedHeader.props!.style as (s: { pressed: boolean }) => unknown[])({ pressed: false }),
    );
    expect(omittedHeaderStyle.minHeight).toBe(32);
  });
});
