import React from "react";
import TestRenderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ThemeColors } from "../client/ui/theme-colors.js";

vi.mock("react-native", () => ({
  Platform: { OS: "web", select: (spec: Record<string, unknown>) => spec.web ?? spec.default },
  Pressable: "Pressable",
  Text: "Text",
  View: "View",
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
}));

const LIGHT_COLORS: ThemeColors = {
  surface0: "#f7f8f9",
  surface1: "#ffffff",
  surface2: "#f1f2f4",
  border: "#e5e7eb",
  foreground: "#181a1f",
  foregroundMuted: "#666d78",
  accent: "#1d6f42",
  accentForeground: "#ffffff",
  statusSuccess: "#1d6f42",
  statusWarning: "#b45309",
  statusDanger: "#c9372c",
};

const THEME = { colors: LIGHT_COLORS };

const refreshButtonPath = "../client/ui/refresh-button.js";
const stylesPath = "../client/ui/styles.js";

type RefreshButtonModule = {
  RefreshButton: React.ComponentType<{
    refreshing: boolean;
    failed?: boolean;
    onPress(): void;
    styles: Record<string, unknown>;
    theme: typeof THEME;
    compact?: boolean;
    size?: number;
  }>;
  ringHalfRotations: (progress: number) => {
    rightDeg: number;
    leftDeg: number;
    showRight: boolean;
    showLeft: boolean;
    complete: boolean;
  };
  inFlightRingProgress: (elapsedMs: number) => number;
  closingRingDurationMs: (fromProgress: number) => number;
};

type StylesModule = {
  useStyles: (theme: typeof THEME, compact: boolean) => Record<string, Record<string, unknown>>;
};

function StyledHarness({
  useStylesHook,
  render,
}: {
  useStylesHook: StylesModule["useStyles"];
  render: (styles: Record<string, Record<string, unknown>>) => React.ReactNode;
}) {
  const styles = useStylesHook(THEME, false);
  return React.createElement(React.Fragment, null, render(styles));
}

function renderWithStyles(
  useStylesHook: StylesModule["useStyles"],
  render: (styles: Record<string, Record<string, unknown>>) => React.ReactNode,
): ReactTestRenderer {
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(React.createElement(StyledHarness, { useStylesHook, render }));
  });
  return renderer;
}

describe("RefreshButton geometry helpers", () => {
  it("maps normalized progress [0..1] onto clockwise right/left half-circle rotations and complete state", async () => {
    const { ringHalfRotations, inFlightRingProgress, closingRingDurationMs } = (await import(
      refreshButtonPath
    )) as RefreshButtonModule;

    expect(ringHalfRotations(0)).toEqual({
      rightDeg: -135,
      leftDeg: -135,
      showRight: false,
      showLeft: false,
      complete: false,
    });
    expect(ringHalfRotations(0.25)).toEqual({
      rightDeg: -45,
      leftDeg: -135,
      showRight: true,
      showLeft: false,
      complete: false,
    });
    expect(ringHalfRotations(0.5)).toEqual({
      rightDeg: 45,
      leftDeg: -135,
      showRight: true,
      showLeft: false,
      complete: false,
    });
    expect(ringHalfRotations(0.75)).toEqual({
      rightDeg: 45,
      leftDeg: -45,
      showRight: true,
      showLeft: true,
      complete: false,
    });
    expect(ringHalfRotations(1)).toEqual({
      rightDeg: 45,
      leftDeg: 45,
      showRight: true,
      showLeft: true,
      complete: true,
    });
    expect(ringHalfRotations(Number.NaN).showRight).toBe(false);
    expect(ringHalfRotations(1.5).complete).toBe(true);

    expect(inFlightRingProgress(0)).toBeCloseTo(0.06, 5);
    expect(inFlightRingProgress(650)).toBeGreaterThan(0.5);
    expect(inFlightRingProgress(60_000)).toBeLessThanOrEqual(0.85);

    expect(closingRingDurationMs(0.06)).toBeGreaterThan(350);
    expect(closingRingDurationMs(0.85)).toBe(240);
  });
});

describe("RefreshButton component", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("transitions idle -> refreshing -> closed ring with Check -> idle after hold", async () => {
    const { RefreshButton } = (await import(refreshButtonPath)) as RefreshButtonModule;
    const { useStyles } = (await import(stylesPath)) as StylesModule;
    const onPress = vi.fn();
    let refreshing = false;

    const makeElement = (styles: Record<string, Record<string, unknown>>) =>
      React.createElement(RefreshButton, {
        refreshing,
        failed: false,
        onPress,
        styles,
        theme: THEME,
        compact: false,
      });

    const tree = renderWithStyles(useStyles, makeElement);
    try {
      // Idle: shows RefreshCw, no progress ring, clickable.
      const pressable = tree.root.findByProps({ testID: "mux-refresh-button" });
      expect(pressable.props.accessibilityLabel).toBe("Refresh");
      expect(pressable.props.accessibilityHint).toBe("Shortcut: R");
      expect(pressable.props.disabled).toBe(false);
      expect(tree.root.findAllByProps({ testID: "mux-refresh-ring" })).toHaveLength(0);
      expect(tree.root.findByType("Icon" as never).props.name).toBe("RefreshCw");

      act(() => {
        (pressable.props.onPress as () => void)();
      });
      expect(onPress).toHaveBeenCalledOnce();

      // Refreshing: shows progress ring, keeps RefreshCw (rotating), disables button.
      refreshing = true;
      act(() => {
        tree.update(React.createElement(StyledHarness, { useStylesHook: useStyles, render: makeElement }));
      });
      expect(tree.root.findByProps({ testID: "mux-refresh-button" }).props.accessibilityLabel).toBe("Refreshing");
      expect(tree.root.findByProps({ testID: "mux-refresh-button" }).props.disabled).toBe(true);
      expect(tree.root.findAllByProps({ testID: "mux-refresh-ring" })).toHaveLength(1);
      expect(tree.root.findByType("Icon" as never).props.name).toBe("RefreshCw");

      // Refresh completes: ring closes to 360° and icon switches to Check.
      refreshing = false;
      act(() => {
        tree.update(React.createElement(StyledHarness, { useStylesHook: useStyles, render: makeElement }));
      });
      expect(tree.root.findByProps({ testID: "mux-refresh-button" }).props.accessibilityLabel).toBe("Refresh");
      expect(tree.root.findByProps({ testID: "mux-refresh-button" }).props.disabled).toBe(false);
      expect(tree.root.findAllByProps({ testID: "mux-refresh-ring" })).toHaveLength(1);
      expect(tree.root.findByType("Icon" as never).props.name).toBe("Check");

      // After hold period, resets cleanly to idle (RefreshCw, no ring).
      act(() => {
        vi.advanceTimersByTime(700);
      });
      expect(tree.root.findAllByProps({ testID: "mux-refresh-ring" })).toHaveLength(0);
      expect(tree.root.findByType("Icon" as never).props.name).toBe("RefreshCw");
    } finally {
      act(() => {
        tree.unmount();
      });
    }
  });

  it("resets directly to idle without showing a Check icon when refresh ends with an error", async () => {
    const { RefreshButton } = (await import(refreshButtonPath)) as RefreshButtonModule;
    const { useStyles } = (await import(stylesPath)) as StylesModule;
    let refreshing = true;
    let failed = false;

    const makeElement = (styles: Record<string, Record<string, unknown>>) =>
      React.createElement(RefreshButton, {
        refreshing,
        failed,
        onPress: vi.fn(),
        styles,
        theme: THEME,
      });

    const tree = renderWithStyles(useStyles, makeElement);
    try {
      expect(tree.root.findAllByProps({ testID: "mux-refresh-ring" })).toHaveLength(1);

      refreshing = false;
      failed = true;
      act(() => {
        tree.update(React.createElement(StyledHarness, { useStylesHook: useStyles, render: makeElement }));
      });

      expect(tree.root.findAllByProps({ testID: "mux-refresh-ring" })).toHaveLength(0);
      expect(tree.root.findByType("Icon" as never).props.name).toBe("RefreshCw");
    } finally {
      act(() => {
        tree.unmount();
      });
    }
  });

  it("shows focus outline for keyboard focus (:focus-visible) and suppresses it for pointer clicks", async () => {
    const { RefreshButton } = (await import(refreshButtonPath)) as RefreshButtonModule;
    const { useStyles } = (await import(stylesPath)) as StylesModule;
    let capturedStyles!: Record<string, Record<string, unknown>>;

    const tree = renderWithStyles(useStyles, (styles) => {
      capturedStyles = styles;
      return React.createElement(RefreshButton, {
        refreshing: false,
        onPress: vi.fn(),
        styles,
        theme: THEME,
      });
    });
    try {
      const btn = () => tree.root.findByProps({ testID: "mux-refresh-button" });
      type StyleFn = (state: { pressed: boolean; hovered?: boolean; focused?: boolean }) => unknown[];

      // Pointer click focus (`:focus-visible` false) must NOT leave a green outline ring.
      act(() => {
        (btn().props.onFocus as (e: unknown) => void)({ target: { matches: () => false } });
      });
      expect((btn().props.style as StyleFn)({ pressed: false, hovered: false, focused: true })).not.toContain(
        capturedStyles.focused,
      );

      // Keyboard focus (`:focus-visible` true) keeps the accessible focus outline.
      act(() => {
        (btn().props.onFocus as (e: unknown) => void)({ target: { matches: () => true } });
      });
      expect((btn().props.style as StyleFn)({ pressed: false, hovered: false, focused: true })).toContain(
        capturedStyles.focused,
      );
    } finally {
      act(() => {
        tree.unmount();
      });
    }
  });
});
