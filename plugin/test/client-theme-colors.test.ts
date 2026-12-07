import { describe, expect, it } from "vitest";
import {
  compositeOver,
  contrastRatio,
  derivePalette,
  deriveReadableTone,
  isDarkTheme,
  mixHex,
  parseColor,
  parseHex,
  withAlpha,
  type ThemeColors,
} from "../client/ui/theme-colors.js";

/** Exact Paseo v0.19.3 built-in theme palettes as exposed via `PluginTheme["colors"]`. */
const PASEO_THEMES: Readonly<Record<string, ThemeColors>> = {
  Light: {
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
  },
  DefaultDark: {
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
  MonoDark: {
    surface0: "#18181b",
    surface1: "#1f1f22",
    surface2: "#27272a",
    border: "#27272a",
    foreground: "#fafafa",
    foregroundMuted: "#a1a1aa",
    accent: "#e4e4e7",
    accentForeground: "#18181b",
    statusSuccess: "#6cb17b",
    statusWarning: "#c09664",
    statusDanger: "#d8847b",
  },
  BlueDark: {
    surface0: "#161820",
    surface1: "#1c1e27",
    surface2: "#252731",
    border: "#242636",
    foreground: "#fafafa",
    foregroundMuted: "#9a9db0",
    accent: "#3b6fcf",
    accentForeground: "#ffffff",
    statusSuccess: "#6cb17b",
    statusWarning: "#c09664",
    statusDanger: "#d8847b",
  },
  WarmDark: {
    surface0: "#1f1f1e",
    surface1: "#262523",
    surface2: "#2f2d2b",
    border: "#2c2a27",
    foreground: "#fafafa",
    foregroundMuted: "#ada9a5",
    accent: "#d97757",
    accentForeground: "#ffffff",
    statusSuccess: "#6cb17b",
    statusWarning: "#c09664",
    statusDanger: "#d8847b",
  },
  OledDark: {
    surface0: "#000000",
    surface1: "#0a0a0a",
    surface2: "#181818",
    border: "#1c1c1c",
    foreground: "#fafafa",
    foregroundMuted: "#a1a1aa",
    accent: "#20744A",
    accentForeground: "#ffffff",
    statusSuccess: "#6cb17b",
    statusWarning: "#c09664",
    statusDanger: "#d8847b",
  },
};

describe("theme color utilities", () => {
  it("parses 3-, 4-, 6-, and 8-digit hex strings and rejects non-hex inputs", () => {
    expect(parseHex("#fff")).toEqual([1, 1, 1]);
    expect(parseHex("#000f")).toEqual([0, 0, 0]);
    expect(parseHex("#20744A")).not.toBeNull();
    expect(parseHex("#20744A80")).not.toBeNull();
    expect(parseHex("rgba(1,2,3,0.5)")).toBeNull();
    expect(parseHex("transparent")).toBeNull();
    expect(parseHex("#12345")).toBeNull();
  });

  it("detects dark vs light themes from surface0 and defaults to dark on non-hex", () => {
    expect(isDarkTheme("#ffffff")).toBe(false);
    expect(isDarkTheme("#181B1A")).toBe(true);
    expect(isDarkTheme("#000000")).toBe(true);
    expect(isDarkTheme("var(--bg)")).toBe(true);
  });

  it("applies alpha cleanly to hex and rgb/rgba strings and falls back safely otherwise", () => {
    expect(withAlpha("#6cb17b", 0.16)).toBe("rgba(108, 177, 123, 0.16)");
    expect(withAlpha("rgb(108, 177, 123)", 0.12)).toBe("rgba(108, 177, 123, 0.12)");
    expect(withAlpha("rgba(108, 177, 123, 0.5)", 0.2)).toBe("rgba(108, 177, 123, 0.2)");
    expect(withAlpha("var(--accent)", 0.16)).toBe("var(--accent)");
  });

  it("falls back safely in mixHex and contrastRatio on non-hex colors", () => {
    expect(mixHex("var(--a)", "#ffffff", 0.5)).toBe("var(--a)");
    expect(mixHex("#000000", "var(--b)", 0.5)).toBe("#000000");
    expect(contrastRatio("var(--a)", "#ffffff")).toBeNull();
  });
});

describe("derivePalette WCAG AA contrast across all Paseo themes", () => {
  for (const [name, colors] of Object.entries(PASEO_THEMES)) {
    it(`meets >= 4.5:1 contrast for tinted pills, buttons, and destructive actions on ${name}`, () => {
      const palette = derivePalette(colors);
      const isDark = name !== "Light";
      expect(palette.isDark).toBe(isDark);

      const accentAlpha = isDark ? 0.18 : 0.12;
      const tintAlpha = isDark ? 0.16 : 0.12;

      // Readable accent (Open chat, selected filter chip, remote host badge, working glyph)
      const accentOnSurface = contrastRatio(palette.readableAccent, colors.surface1)!;
      const accentOnTint = contrastRatio(
        palette.readableAccent,
        compositeOver(palette.readableAccent, accentAlpha, colors.surface1),
      )!;
      expect(accentOnSurface).toBeGreaterThanOrEqual(4.5);
      expect(accentOnTint).toBeGreaterThanOrEqual(4.5);

      // Semantic status pills (Online/success, warning, danger) on surface1 and their tints
      for (const tone of [palette.statusSuccess, palette.statusWarning, palette.statusDanger]) {
        expect(contrastRatio(tone, colors.surface1)!).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(tone, compositeOver(tone, tintAlpha, colors.surface1))!).toBeGreaterThanOrEqual(4.5);
      }

      // Solid destructive button foreground on statusDanger fill
      expect(contrastRatio(palette.dangerForeground, colors.statusDanger)!).toBeGreaterThanOrEqual(4.5);

      // Neutral elevated pill/button surface3 with foreground text and crisp rim separation
      expect(contrastRatio(colors.foreground, palette.surface3)!).toBeGreaterThanOrEqual(7);
      expect(palette.surface3).not.toBe(colors.surface1);
      expect(palette.pillBorder).not.toBe(palette.surface3);
    });
  }

  it("keeps Light and MonoDark accents untouched when they already pass WCAG AA", () => {
    expect(derivePalette(PASEO_THEMES.Light!).readableAccent).toBe(PASEO_THEMES.Light!.accent);
    expect(derivePalette(PASEO_THEMES.MonoDark!).readableAccent).toBe(PASEO_THEMES.MonoDark!.accent);
  });

  it("lifts DefaultDark dark-green accent (#20744A) so Open chat is readable on dark cards", () => {
    const rawContrast = contrastRatio(PASEO_THEMES.DefaultDark!.accent, PASEO_THEMES.DefaultDark!.surface2)!;
    expect(rawContrast).toBeLessThan(3);
    const derived = derivePalette(PASEO_THEMES.DefaultDark!);
    expect(derived.readableAccent).not.toBe(PASEO_THEMES.DefaultDark!.accent);
    expect(contrastRatio(derived.readableAccent, PASEO_THEMES.DefaultDark!.surface1)!).toBeGreaterThanOrEqual(4.5);
  });

  it("strips alpha from passing 4- and 8-digit hex inputs in deriveReadableTone while preserving opaque hex", () => {
    expect(deriveReadableTone("#7ccba080", "#1E2120", "#fafafa", 0.18)).toBe("#7ccba0");
    expect(deriveReadableTone("#fff8", "#1E2120", "#fafafa", 0.18)).toBe("#ffffff");
    expect(deriveReadableTone("#7CCBA0", "#1E2120", "#fafafa", 0.18)).toBe("#7CCBA0");
  });

  it("handles non-hex custom theme colors without throwing", () => {
    const nonHex: ThemeColors = {
      surface0: "rgb(20, 20, 20)",
      surface1: "rgb(30, 30, 30)",
      surface2: "rgb(40, 40, 40)",
      border: "rgba(255, 255, 255, 0.1)",
      foreground: "white",
      foregroundMuted: "gray",
      accent: "rgb(32, 116, 74)",
      accentForeground: "white",
      statusSuccess: "rgb(108, 177, 123)",
      statusWarning: "rgb(192, 150, 100)",
      statusDanger: "rgb(216, 132, 123)",
    };
    const palette = derivePalette(nonHex);
    expect(palette.isDark).toBe(true);
    expect(palette.surface3).toBe(nonHex.surface2);
    expect(palette.accentTint).toBe("rgba(32, 116, 74, 0.18)");
    expect(palette.successTint).toBe("rgba(108, 177, 123, 0.16)");
    // rgb() is readable now, so the solid danger fill picks its higher-contrast text (the dark surface).
    expect(palette.dangerForeground).toBe(nonHex.surface0);
  });

  it("never tints an unparseable tone into a fill the same color as its text", () => {
    const hsl: ThemeColors = {
      surface0: "#181B1A",
      surface1: "#1E2120",
      surface2: "#2A2E2C",
      border: "#2F3432",
      foreground: "#fafafa",
      foregroundMuted: "#a1a1aa",
      accent: "hsl(150 57% 29%)",
      accentForeground: "#ffffff",
      statusSuccess: "oklch(0.7 0.1 150)",
      statusWarning: "orange",
      statusDanger: "#d8847b",
    };
    const palette = derivePalette(hsl);
    expect(palette.readableAccent).toBe(hsl.accent);
    for (const [tone, tintColor] of [
      [palette.readableAccent, palette.accentTint],
      [palette.statusSuccess, palette.successTint],
      [palette.statusWarning, palette.warningTint],
    ] as const) {
      expect(tintColor).not.toBe(tone);
      expect(tintColor).toBe(palette.surface3);
    }
    expect(palette.dangerTint).toMatch(/^rgba\(/);
  });

  it("keeps translucent theme colors translucent", () => {
    expect(parseColor("#ffffff14")).toEqual({ rgb: [1, 1, 1], alpha: 0x14 / 255 });
    expect(parseColor("#0008")!.alpha).toBeCloseTo(0x88 / 255);
    expect(parseColor("rgba(255, 255, 255, 0.1)")).toEqual({ rgb: [1, 1, 1], alpha: 0.1 });
    expect(parseColor("rgb(0 0 0 / 50%)")).toEqual({ rgb: [0, 0, 0], alpha: 0.5 });
    expect(parseColor("hsl(0 0% 0%)")).toBeNull();

    expect(mixHex("#ffffff14", "#000000", 0.5)).toBe("rgba(128, 128, 128, 0.078)");
    expect(mixHex("rgba(255, 255, 255, 0.1)", "#fafafa", 0.1)).toMatch(/, 0\.1\)$/);
    expect(mixHex("#ffffff", "#000000", 0.5)).toBe("#808080");

    const palette = derivePalette({ ...PASEO_THEMES.DefaultDark!, border: "#ffffff14" });
    expect(palette.borderControl).toMatch(/^rgba\(.*, 0\.078\)$/);
    expect(palette.pillBorder).toMatch(/^#/);
  });

  it("reads light and dark themes written in rgb()", () => {
    expect(isDarkTheme("rgb(255, 255, 255)")).toBe(false);
    expect(isDarkTheme("rgba(250, 250, 250, 1)")).toBe(false);
    expect(isDarkTheme("rgb(20, 20, 20)")).toBe(true);
    expect(derivePalette({ ...PASEO_THEMES.Light!, surface0: "rgb(255, 255, 255)" }).isDark).toBe(false);
  });
});
