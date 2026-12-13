import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { overviewAgentSchema, type OverviewAgent } from "../shared/rpc.js";
import type { FlatAgent } from "../client/view.js";
import type { PaneSection } from "../client/view-sections.js";
import {
  act,
  collectText,
  findHost,
  renderTree,
  spyMemoComponent,
  type MountedTree,
} from "./support/react-test-harness.js";

/**
 * Real render-count and tick-isolation harness for issue #72:
 * mounts real `WorkspaceSection` -> `PaneRow` -> `PaneRowContent` -> `useTick` through `react-test-renderer`
 * (real React Fiber, hooks, effects, and `React.memo` shallow-prop bailout), proving that leaf ticks update both
 * visible times and VoiceOver `accessibilityLabel` without re-rendering unchanged sections or parent rows, and
 * that static / filtered / empty lists schedule zero timers.
 */

const appStateListeners = new Set<(state: string) => void>();
const appStateMock = {
  currentState: "active",
  addEventListener: vi.fn((_event: string, listener: (state: string) => void) => {
    appStateListeners.add(listener);
    return {
      remove: vi.fn(() => {
        appStateListeners.delete(listener);
      }),
    };
  }),
};

vi.mock("react-native", () => ({
  AppState: appStateMock,
  Platform: { OS: "ios", select: <T,>(spec: { ios?: T; default?: T }) => spec.ios ?? spec.default },
  Pressable: "Pressable",
  Text: "Text",
  View: "View",
}));

vi.mock("@getpaseo/plugin/client", () => ({
  usePaseo: () => ({ workspaces: { open: vi.fn() } }),
  useRpc: () => vi.fn(async () => ({})),
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  copyText: vi.fn(async () => {}),
  Icon: "Icon",
  ProviderIcon: undefined,
  useToast: () => ({ show: vi.fn(), error: vi.fn() }),
}));

vi.mock("@tanstack/react-query", () => ({
  useIsMutating: () => 0,
  useMutation: () => ({ mutate: vi.fn(), isPending: false, error: null }),
  useQuery: () => ({ data: undefined, error: null, dataUpdatedAt: 0, refetch: vi.fn() }),
  useQueryClient: () => ({ invalidateQueries: vi.fn(async () => {}) }),
}));

const NOW = Date.parse("2026-11-12T12:00:00Z");

const THEME = {
  colors: {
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
  },
};

function makeFlatAgent(wsId: string, wsNumber: number, extra: Partial<OverviewAgent>): FlatAgent {
  const agent = overviewAgentSchema.parse({
    terminalId: `${wsId}:t1`,
    paneId: `${wsId}:p1`,
    name: null,
    title: "Agent",
    kind: "claude",
    harness: "Claude Code",
    provider: "mux-claude",
    status: "idle",
    cwd: "/repo",
    paseoAgentId: null,
    attachCommand: "hc attach t1",
    attach: { command: "hc", args: ["attach", "t1"] },
    inputReady: true,
    canRestart: true,
    paneNumber: 1,
    ...extra,
  });
  return {
    agent,
    workspace: { id: wsId, number: wsNumber, label: `ws-${wsNumber}`, cwd: "/repo" },
    tab: { id: `${wsId}:tab1`, number: 1, label: "main" },
    tabPanes: 1,
  };
}

let mountedTree: MountedTree | null = null;
const activeSpies: Array<{ restore(): void }> = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  appStateListeners.clear();
  appStateMock.currentState = "active";
  appStateMock.addEventListener.mockClear();
  mountedTree = null;
});

afterEach(() => {
  mountedTree?.unmount();
  mountedTree = null;
  while (activeSpies.length > 0) activeSpies.pop()?.restore();
  vi.useRealTimers();
});

const noop = () => {};

function HostRoot({
  sections,
  WorkspaceSection,
  useStyles,
}: {
  sections: PaneSection[];
  WorkspaceSection: React.ComponentType<Record<string, unknown>>;
  useStyles: (theme: typeof THEME, compact: boolean) => Record<string, unknown>;
}) {
  const styles = useStyles(THEME, true);
  return React.createElement(
    React.Fragment,
    null,
    sections.map((section) =>
      React.createElement(WorkspaceSection, {
        key: section.workspace.id,
        section,
        skewMs: 0,
        multiHost: false,
        canEnablePiInput: false,
        compact: true,
        theme: THEME,
        styles,
        navigation: undefined,
        onChanged: noop,
        onMore: noop,
        onNew: noop,
      }),
    ),
  );
}

describe("leaf clock tick isolation and render counts (Issue #72)", () => {
  it("ticks only active PaneRowContent leaves (updating visible times and accessibilityLabel) without re-rendering WorkspaceSection, PaneRow, or static leaves", async () => {
    const wsPath = "../client/ui/workspace-section.js";
    const rowPath = "../client/ui/pane-row.js";
    const stylesPath = "../client/ui/styles.js";
    const [{ WorkspaceSection }, { PaneRow, PaneRowContent }, { useStyles }] = await Promise.all([
      import(wsPath) as Promise<{ WorkspaceSection: React.ComponentType<Record<string, unknown>> }>,
      import(rowPath) as Promise<{
        PaneRow: React.ComponentType<Record<string, unknown>>;
        PaneRowContent: React.ComponentType<Record<string, unknown>>;
      }>,
      import(stylesPath) as Promise<{ useStyles: (theme: typeof THEME, compact: boolean) => Record<string, unknown> }>,
    ]);

    const sectionSpy = spyMemoComponent<{ section: PaneSection }>(
      WorkspaceSection,
      (props) => props.section.workspace.id,
    );
    const rowSpy = spyMemoComponent<{ item: FlatAgent }>(
      PaneRow,
      (props) => props.item.agent.terminalId,
    );
    const contentSpy = spyMemoComponent<{ item: FlatAgent }>(
      PaneRowContent,
      (props) => props.item.agent.terminalId,
    );
    activeSpies.push(sectionSpy, rowSpy, contentSpy);

    const coolingItem = makeFlatAgent("hc:ws:1", 1, {
      terminalId: "hc:t-cooling",
      title: "Cooling agent",
      status: "blocked",
      cache: {
        provider: "anthropic",
        anchorAt: new Date(NOW - 255 * 1000).toISOString(), // 45s left -> 1 Hz
        ttlSec: 300,
        ttlKnown: false,
      },
    });
    const staticShell = makeFlatAgent("hc:ws:2", 2, {
      terminalId: "hc:t-shell",
      title: "zsh",
      kind: null,
      harness: null,
      provider: null,
      status: "unknown",
      plain: true,
      isShell: true,
      program: "zsh",
    });
    const slowIdle = makeFlatAgent("hc:ws:2", 2, {
      terminalId: "hc:t-idle",
      title: "Idle agent",
      status: "idle",
      lastActivityAt: new Date(NOW - 60 * 1000).toISOString(), // 1m ago -> 15s tick
    });

    const sectionCooling: PaneSection = {
      workspace: coolingItem.workspace,
      items: [coolingItem],
      remoteMachines: [],
      hosts: ["local"],
    };
    const sectionUnchanged: PaneSection = {
      workspace: staticShell.workspace,
      items: [staticShell, slowIdle],
      remoteMachines: [],
      hosts: ["local"],
    };

    const renderSections = (sections: PaneSection[]) =>
      React.createElement(HostRoot, { sections, WorkspaceSection, useStyles });

    mountedTree = renderTree(renderSections([sectionCooling, sectionUnchanged]));

    const leafNode = (terminalId: string) =>
      mountedTree!.root.find(
        (node) =>
          node.type === contentSpy.innerType &&
          (node.props as { item?: FlatAgent }).item?.agent.terminalId === terminalId,
      );
    const leafText = (terminalId: string) => collectText(leafNode(terminalId)).join("");
    const leafA11yLabel = (terminalId: string) => {
      const pressable = findHost(leafNode(terminalId), "Pressable");
      return typeof pressable.props.accessibilityLabel === "string" ? pressable.props.accessibilityLabel : "";
    };

    expect(sectionSpy.keys()).toEqual(["hc:ws:1", "hc:ws:2"]);
    expect(rowSpy.keys()).toEqual(["hc:t-cooling", "hc:t-shell", "hc:t-idle"]);
    expect(contentSpy.keys()).toEqual(["hc:t-cooling", "hc:t-shell", "hc:t-idle"]);

    expect(leafText("hc:t-cooling")).toContain("cache 45s⚠\uFE0E est.");
    expect(leafA11yLabel("hc:t-cooling")).toContain("cache estimated cold in less than a minute");
    expect(leafA11yLabel("hc:t-idle")).toContain("active 1 minute ago");
    // Only 1 shared AppState listener across all mounted leaves (static shell didn't even subscribe).
    expect(appStateMock.addEventListener).toHaveBeenCalledTimes(1);
    expect(appStateListeners.size).toBe(1);
    // 2 timers total (1 per active row, never duplicated): 1s for coolingLeaf + 15s for idleLeaf (0 for static shellLeaf).
    expect(vi.getTimerCount()).toBe(2);

    // Each timer callback arrives in its own macrotask in production, so step one tick per `act()` so React commits
    // and flushes `useEffect` cadence changes between ticks instead of batching all fake ticks into a single commit.
    const advanceBySteps = (totalMs: number, stepMs = 1_000) => {
      for (let elapsed = 0; elapsed < totalMs; elapsed += stepMs) {
        const delta = Math.min(stepMs, totalMs - elapsed);
        act(() => {
          vi.advanceTimersByTime(delta);
        });
      }
    };

    // Advance 5 seconds: 5 1 Hz ticks on coolingLeaf ONLY.
    advanceBySteps(5_000);
    expect(sectionSpy.count("hc:ws:1")).toBe(1);
    expect(sectionSpy.count("hc:ws:2")).toBe(1);
    for (const key of rowSpy.keys()) expect(rowSpy.count(key)).toBe(1);
    expect(contentSpy.count("hc:t-shell")).toBe(1);
    expect(contentSpy.count("hc:t-idle")).toBe(1);
    expect(contentSpy.count("hc:t-cooling")).toBe(6);
    expect(leafText("hc:t-cooling")).toContain("cache 40s⚠\uFE0E est.");

    // Advance another 10 seconds (15s total): idleLeaf ticks once, unchanged sections & PaneRows STILL never re-render.
    advanceBySteps(10_000);
    expect(sectionSpy.count("hc:ws:1")).toBe(1);
    expect(sectionSpy.count("hc:ws:2")).toBe(1);
    for (const key of rowSpy.keys()) expect(rowSpy.count(key)).toBe(1);
    expect(contentSpy.count("hc:t-shell")).toBe(1);
    expect(contentSpy.count("hc:t-idle")).toBe(2);
    expect(contentSpy.count("hc:t-cooling")).toBe(16);
    expect(leafText("hc:t-cooling")).toContain("cache 30s⚠\uFE0E est.");

    // Advance past countdown expiry (30s more -> 45s elapsed): compact cache goes cold -> `1000 -> 60000` (speech cadence), dropping the 1 Hz timer with zero leaks.
    advanceBySteps(30_000);
    expect(leafText("hc:t-cooling")).toContain("cache cold est.");
    expect(leafA11yLabel("hc:t-cooling")).toContain("cache estimated cold less than a minute ago");
    expect(vi.getTimerCount()).toBe(2); // 1 slow 60s timer for coolingLeaf speech + 1 15s timer for idleLeaf
    const coolingRendersAtCold = contentSpy.count("hc:t-cooling");
    advanceBySteps(5_000);
    expect(contentSpy.count("hc:t-cooling")).toBe(coolingRendersAtCold); // no leaked 1 Hz timer

    // Advance 10s more (60s total elapsed): idleLeaf updates BOTH visible time and VoiceOver accessibilityLabel ("active 1 minute ago" -> "active 2 minutes ago") without re-rendering PaneRow or WorkspaceSection.
    advanceBySteps(10_000);
    expect(leafText("hc:t-idle")).toContain("active 2m");
    expect(leafA11yLabel("hc:t-idle")).toContain("active 2 minutes ago");
    expect(sectionSpy.count("hc:ws:1")).toBe(1);
    expect(sectionSpy.count("hc:ws:2")).toBe(1);
    for (const key of rowSpy.keys()) expect(rowSpy.count(key)).toBe(1);
    expect(contentSpy.count("hc:t-shell")).toBe(1);

    // Advance 45s more (105s total, 60s after cold): coolingLeaf fires its single 60s speech tick and updates accessibilityLabel to 1 minute ago.
    advanceBySteps(45_000, 15_000);
    expect(contentSpy.count("hc:t-cooling")).toBe(coolingRendersAtCold + 1);
    expect(leafA11yLabel("hc:t-cooling")).toContain("cache estimated cold 1 minute ago");

    // Backgrounding the app pauses all remaining leaf timers; resuming catches up immediately and re-arms.
    appStateMock.currentState = "background";
    act(() => {
      for (const listener of appStateListeners) listener("background");
    });
    expect(vi.getTimerCount()).toBe(0);
    const idleRendersWhileBg = contentSpy.count("hc:t-idle");
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(contentSpy.count("hc:t-idle")).toBe(idleRendersWhileBg);

    appStateMock.currentState = "active";
    act(() => {
      for (const listener of appStateListeners) listener("active");
    });
    expect(contentSpy.count("hc:t-idle")).toBeGreaterThan(idleRendersWhileBg);
    expect(vi.getTimerCount()).toBe(2);
    expect(leafText("hc:t-idle")).toContain("active 3m");
    expect(leafA11yLabel("hc:t-idle")).toContain("active 3 minutes ago");
    expect(leafA11yLabel("hc:t-cooling")).toContain("cache estimated cold 2 minutes ago");

    // Filter out active rows so only a static plain shell remains -> zero timers and zero listeners.
    mountedTree.rerender(renderSections([{ ...sectionUnchanged, items: [staticShell] }]));
    expect(vi.getTimerCount()).toBe(0);
    expect(appStateListeners.size).toBe(0);

    // Empty visible list -> still zero timers and zero listeners.
    mountedTree.rerender(renderSections([]));
    expect(vi.getTimerCount()).toBe(0);
    expect(appStateListeners.size).toBe(0);
  });
});
