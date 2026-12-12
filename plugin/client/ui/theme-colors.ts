import type { PluginTheme } from "@getpaseo/plugin";

export type ThemeColors = PluginTheme["colors"];

export interface DerivedPalette {
  readonly isDark: boolean;
  /** Neutral elevated pill/button fill, approximating Paseo's internal `surface3`. */
  readonly surface3: string;
  /** Subtle border for interactive controls and unselected pills. */
  readonly borderControl: string;
  /** Subtle 1px rim for elevated neutral pills/buttons on surface1 cards. */
  readonly pillBorder: string;
  /** Focus border / outline color aligned with Paseo's readable accent. */
  readonly borderFocus: string;
  /** Subtle hover wash over flat surfaces (rows, ghost buttons, list options). */
  readonly hoverSurface: string;
  /** Subtle hover fill for elevated controls (unselected chips, bordered triggers). */
  readonly hoverControl: string;
  /** Accent color lifted when needed to meet WCAG AA (>= 4.5:1) on dark/tinted surfaces. */
  readonly readableAccent: string;
  /** Calibrated semantic foreground colors meeting WCAG AA on surface1 and their own tints. */
  readonly statusSuccess: string;
  readonly statusWarning: string;
  readonly statusDanger: string;
  /** Low-saturation Paseo-native pill tints (16-18% dark, 12% light). */
  readonly accentTint: string;
  readonly successTint: string;
  readonly warningTint: string;
  readonly dangerTint: string;
  /** High-contrast foreground color for solid destructive buttons (`statusDanger` fill). */
  readonly dangerForeground: string;
}

type Rgb = readonly [number, number, number];

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function toHexByte(channel: number): string {
  return Math.round(clamp01(channel) * 255)
    .toString(16)
    .padStart(2, "0");
}

/** Parses `#rgb`, `#rgba`, `#rrggbb`, or `#rrggbbaa` into normalized RGB `[0..1]`, or null for non-hex strings. */
export function parseHex(color: string): Rgb | null {
  const trimmed = color.trim();
  if (!trimmed.startsWith("#")) return null;
  const hex = trimmed.slice(1);
  if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
  if (hex.length === 3 || hex.length === 4) {
    return [
      Number.parseInt(hex[0]! + hex[0]!, 16) / 255,
      Number.parseInt(hex[1]! + hex[1]!, 16) / 255,
      Number.parseInt(hex[2]! + hex[2]!, 16) / 255,
    ];
  }
  if (hex.length === 6 || hex.length === 8) {
    return [
      Number.parseInt(hex.slice(0, 2), 16) / 255,
      Number.parseInt(hex.slice(2, 4), 16) / 255,
      Number.parseInt(hex.slice(4, 6), 16) / 255,
    ];
  }
  return null;
}

export function formatHex([r, g, b]: Rgb): string {
  return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
}

interface ParsedColor {
  readonly rgb: Rgb;
  /** Opacity in `[0..1]`; `1` for opaque colors. */
  readonly alpha: number;
}

const RGB_FUNCTION =
  /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*(?:[,/]\s*([\d.]+)(%?)\s*)?\)$/i;

/** Parses hex (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`) or `rgb()`/`rgba()` colors, keeping alpha; null otherwise. */
export function parseColor(color: string): ParsedColor | null {
  const trimmed = color.trim();
  const rgb = parseHex(trimmed);
  if (rgb) {
    const hex = trimmed.slice(1);
    const alphaHex = hex.length === 4 ? hex[3]! + hex[3]! : hex.length === 8 ? hex.slice(6, 8) : "ff";
    return { rgb, alpha: Number.parseInt(alphaHex, 16) / 255 };
  }
  const match = trimmed.match(RGB_FUNCTION);
  if (!match) return null;
  const channels = [match[1], match[2], match[3]].map((value) => clamp01(Number(value) / 255));
  const alphaRaw = match[4] === undefined ? 1 : Number(match[4]) / (match[5] ? 100 : 1);
  return { rgb: [channels[0]!, channels[1]!, channels[2]!], alpha: clamp01(alphaRaw) };
}

function formatColor({ rgb, alpha }: ParsedColor): string {
  if (alpha >= 1) return formatHex(rgb);
  const [r, g, b] = rgb.map((channel) => Math.round(clamp01(channel) * 255));
  return `rgba(${r}, ${g}, ${b}, ${Number(clamp01(alpha).toFixed(3))})`;
}

function linearize(channel: number): number {
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance([r, g, b]: Rgb): number {
  return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);
}

/** WCAG 2.1 contrast ratio between two hex or rgb() colors (alpha ignored), or null if either is unparseable. */
export function contrastRatio(a: string, b: string): number | null {
  const colorA = parseColor(a);
  const colorB = parseColor(b);
  if (!colorA || !colorB) return null;
  const lumA = relativeLuminance(colorA.rgb);
  const lumB = relativeLuminance(colorB.rgb);
  const hi = Math.max(lumA, lumB);
  const lo = Math.min(lumA, lumB);
  return (hi + 0.05) / (lo + 0.05);
}

/** Infers dark vs light theme from `surface0` luminance (hex or rgb()); defaults to dark if unparseable. */
export function isDarkTheme(surface0: string): boolean {
  const parsed = parseColor(surface0);
  return parsed ? relativeLuminance(parsed.rgb) < 0.5 : true;
}

/**
 * Linearly mixes the RGB of two hex/rgb() colors by `amount` (`0` = `from`, `1` = `to`), keeping `from`'s alpha so a
 * translucent color stays translucent. Opaque results are hex; translucent ones are `rgba()`. Falls back to `from`
 * on unparseable input.
 */
export function mixHex(from: string, to: string, amount: number): string {
  const a = parseColor(from);
  const b = parseColor(to);
  if (!a || !b) return from;
  const t = clamp01(amount);
  const [ar, ag, ab] = a.rgb;
  const [br, bg, bb] = b.rgb;
  return formatColor({ rgb: [ar + (br - ar) * t, ag + (bg - ag) * t, ab + (bb - ab) * t], alpha: a.alpha });
}

/** Applies alpha to a hex or rgb()/rgba() color; falls back to the input string if unparseable. */
export function withAlpha(color: string, alpha: number): string {
  const parsed = parseColor(color);
  if (!parsed) return color;
  const [r, g, b] = parsed.rgb.map((channel) => Math.round(channel * 255));
  return `rgba(${r}, ${g}, ${b}, ${Number(clamp01(alpha).toFixed(3))})`;
}

/** Opaque hex result of compositing `foreground` at `alpha` over `background`. */
export function compositeOver(foreground: string, alpha: number, background: string): string {
  return mixHex(background, foreground, alpha);
}

/**
 * Ensures `color` reaches at least `minContrast` against both `surface` and its own `tintAlpha` overlay on `surface`,
 * mixing minimally toward `towardFg` only when needed (approximating Paseo's internal `accentBright` on dark themes).
 */
export function deriveReadableTone(
  color: string,
  surface: string,
  towardFg: string,
  tintAlpha: number,
  minContrast = 4.5,
): string {
  const parsed = parseColor(color);
  if (!parsed || !parseColor(surface) || !parseColor(towardFg)) return color;
  // Text is drawn opaque, so judge (and return) the color without its alpha.
  const opaque = parsed.alpha < 1 ? formatHex(parsed.rgb) : color;
  const passes = (candidate: string): boolean => {
    const onSurface = contrastRatio(candidate, surface) ?? 0;
    const onTint = contrastRatio(candidate, compositeOver(candidate, tintAlpha, surface)) ?? 0;
    return onSurface >= minContrast && onTint >= minContrast;
  };
  if (passes(opaque)) return opaque;
  if (!passes(towardFg)) return towardFg;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 12; i++) {
    const mid = (lo + hi) / 2;
    if (passes(mixHex(opaque, towardFg, mid))) hi = mid;
    else lo = mid;
  }
  return mixHex(opaque, towardFg, hi);
}

/** Picks the higher-contrast text color (`#ffffff` vs `surface0`) for a solid colored fill. */
export function pickSolidForeground(fill: string, surface0: string, fallback: string): string {
  const onWhite = contrastRatio("#ffffff", fill);
  const onSurface = contrastRatio(surface0, fill);
  if (onWhite === null || onSurface === null) return fallback;
  return onWhite >= onSurface ? "#ffffff" : surface0;
}

/** Derives Paseo-aligned neutral elevations, readable tones, and low-saturation tints from `PluginTheme["colors"]`. */
export function derivePalette(colors: ThemeColors): DerivedPalette {
  const isDark = isDarkTheme(colors.surface0);
  const tintAlpha = isDark ? 0.16 : 0.12;
  const accentTintAlpha = isDark ? 0.18 : 0.12;
  const surface3 = mixHex(colors.surface2, colors.foreground, isDark ? 0.12 : 0.06);
  const borderControl = mixHex(colors.border, colors.foreground, isDark ? 0.1 : 0.06);
  const pillBorder = isDark
    ? mixHex(surface3, colors.foreground, 0.06)
    : mixHex(colors.border, colors.foreground, 0.05);

  // A tone we can't parse (hsl(), oklch(), a named color) can't be made translucent: tinting it would paint text and
  // fill the same color. Fall back to the neutral elevated fill so the tone stays readable on top of it.
  const tint = (tone: string, alpha: number): string => (parseColor(tone) ? withAlpha(tone, alpha) : surface3);

  const readableAccent = deriveReadableTone(colors.accent, colors.surface1, colors.foreground, accentTintAlpha);
  const statusSuccess = deriveReadableTone(colors.statusSuccess, colors.surface1, colors.foreground, tintAlpha);
  const statusWarning = deriveReadableTone(colors.statusWarning, colors.surface1, colors.foreground, tintAlpha);
  const statusDanger = deriveReadableTone(colors.statusDanger, colors.surface1, colors.foreground, tintAlpha);
  const hoverSurface = parseColor(colors.foreground)
    ? withAlpha(colors.foreground, isDark ? 0.06 : 0.04)
    : colors.surface2;
  const hoverControl = mixHex(surface3, colors.foreground, isDark ? 0.08 : 0.05);

  return {
    isDark,
    surface3,
    borderControl,
    pillBorder,
    borderFocus: readableAccent,
    hoverSurface,
    hoverControl,
    readableAccent,
    statusSuccess,
    statusWarning,
    statusDanger,
    accentTint: tint(readableAccent, accentTintAlpha),
    successTint: tint(statusSuccess, tintAlpha),
    warningTint: tint(statusWarning, tintAlpha),
    dangerTint: tint(statusDanger, tintAlpha),
    dangerForeground: pickSolidForeground(colors.statusDanger, colors.surface0, colors.accentForeground),
  };
}
