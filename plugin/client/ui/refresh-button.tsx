import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import { HIT, paletteFor, type Styles, type Theme, type WebPressableState } from "./styles.js";

export type RefreshPhase = "idle" | "refreshing" | "closing" | "done";

const RING_STROKE = 2;
/** Asymptotic in-flight sweep reaches ~85% smoothly without stalling abruptly on slow remote hosts. */
const IN_FLIGHT_START = 0.06;
const IN_FLIGHT_MAX = 0.85;
const IN_FLIGHT_TAU_MS = 650;
const SPIN_PERIOD_MS = 850;
const MIN_CLOSE_DURATION_MS = 240;
const FULL_CLOSE_DURATION_MS = 420;
const DONE_HOLD_MS = 650;

export interface RingHalfRotations {
  readonly rightDeg: number;
  readonly leftDeg: number;
  readonly showRight: boolean;
  readonly showLeft: boolean;
  readonly complete: boolean;
}

/**
 * Maps normalized progress `[0..1]` onto the two clipped half-circle border rotations
 * used to draw a clockwise closing ring in pure React Native (Web, iOS, and Android).
 */
export function ringHalfRotations(progress: number): RingHalfRotations {
  const clamped = Number.isFinite(progress) ? Math.max(0, Math.min(1, progress)) : 0;
  if (clamped >= 1) {
    return { rightDeg: 45, leftDeg: 45, showRight: true, showLeft: true, complete: true };
  }
  const rightProgress = Math.min(clamped, 0.5) / 0.5;
  const leftProgress = Math.max(0, clamped - 0.5) / 0.5;
  return {
    rightDeg: -135 + rightProgress * 180,
    leftDeg: -135 + leftProgress * 180,
    showRight: rightProgress > 0,
    showLeft: leftProgress > 0,
    complete: false,
  };
}

/** In-flight progress curve climbing asymptotically from `0.06` toward `0.85`. */
export function inFlightRingProgress(elapsedMs: number): number {
  const safeElapsed = Math.max(0, elapsedMs);
  return Math.min(
    IN_FLIGHT_MAX,
    IN_FLIGHT_START + (1 - Math.exp(-safeElapsed / IN_FLIGHT_TAU_MS)) * (IN_FLIGHT_MAX - IN_FLIGHT_START),
  );
}

/** Smooth closing sweep duration (fast local fetches still sweep cleanly to 360°). */
export function closingRingDurationMs(fromProgress: number): number {
  const clamped = Number.isFinite(fromProgress) ? Math.max(0, Math.min(1, fromProgress)) : 0;
  return Math.max(MIN_CLOSE_DURATION_MS, Math.round((1 - clamped) * FULL_CLOSE_DURATION_MS));
}

function nowMs(): number {
  const perf = (globalThis as { performance?: { now?: () => number } }).performance;
  return typeof perf?.now === "function" ? perf.now() : Date.now();
}

function isPointerOnlyFocus(event: unknown): boolean {
  const target = (event as { target?: { matches?: (selector: string) => boolean } } | undefined)?.target;
  if (typeof target?.matches !== "function") return false;
  try {
    return !target.matches(":focus-visible");
  } catch {
    return false;
  }
}

/**
 * Circular refresh button with an animated closing progress ring:
 * - While `refreshing`: rotates `RefreshCw` and advances an accent arc clockwise around the perimeter.
 * - On completion (`refreshing: true -> false` without error): smoothly closes the arc to 360°, shows `Check`,
 *   holds briefly, then resets to idle.
 * - On error (`failed: true`): resets immediately to idle without showing a false completion check.
 * - Suppresses mouse-click focus outlines on web (`:focus-visible` only) so clicking does not leave a stray green ring.
 */
export function RefreshButton({
  refreshing,
  failed = false,
  onPress,
  styles,
  theme,
  compact = false,
  size = 16,
}: {
  refreshing: boolean;
  failed?: boolean;
  onPress(): void;
  styles: Styles;
  theme: Theme;
  compact?: boolean;
  size?: number;
}) {
  const [phase, setPhase] = useState<RefreshPhase>(refreshing ? "refreshing" : "idle");
  const [progress, setProgress] = useState<number>(refreshing ? IN_FLIGHT_START : 0);
  const [spinDeg, setSpinDeg] = useState<number>(0);
  const [pointerFocused, setPointerFocused] = useState(false);

  const prevRefreshingRef = useRef(refreshing);
  const progressRef = useRef(progress);
  const spinDegRef = useRef(spinDeg);
  progressRef.current = progress;
  spinDegRef.current = spinDeg;

  useEffect(() => {
    const wasRefreshing = prevRefreshingRef.current;
    prevRefreshingRef.current = refreshing;

    if (refreshing) {
      setPhase("refreshing");
      if (!wasRefreshing) {
        progressRef.current = IN_FLIGHT_START;
        spinDegRef.current = 0;
        setProgress(IN_FLIGHT_START);
        setSpinDeg(0);
      }
      return;
    }

    if (wasRefreshing) {
      if (failed) {
        progressRef.current = 0;
        spinDegRef.current = 0;
        setProgress(0);
        setSpinDeg(0);
        setPhase("idle");
      } else {
        setPhase("closing");
      }
    }
  }, [refreshing, failed]);

  useEffect(() => {
    if (phase === "idle") return;

    const hasRaf = typeof requestAnimationFrame === "function" && typeof cancelAnimationFrame === "function";
    let frameId: number | null = null;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;

    if (phase === "refreshing") {
      if (!hasRaf) return;
      const startedAt = nowMs();
      const tick = () => {
        if (cancelled) return;
        const elapsed = nowMs() - startedAt;
        const nextProgress = inFlightRingProgress(elapsed);
        const nextSpin = ((elapsed / SPIN_PERIOD_MS) * 360) % 360;
        progressRef.current = nextProgress;
        spinDegRef.current = nextSpin;
        setProgress(nextProgress);
        setSpinDeg(nextSpin);
        frameId = requestAnimationFrame(tick);
      };
      frameId = requestAnimationFrame(tick);
    } else if (phase === "closing") {
      const fromProgress = progressRef.current;
      const fromSpin = spinDegRef.current;
      const durationMs = closingRingDurationMs(fromProgress);
      if (!hasRaf) {
        progressRef.current = 1;
        spinDegRef.current = 0;
        setProgress(1);
        setSpinDeg(0);
        setPhase("done");
        return;
      }
      const startedAt = nowMs();
      const tick = () => {
        if (cancelled) return;
        const t = Math.min(1, (nowMs() - startedAt) / durationMs);
        const eased = 1 - (1 - t) ** 3;
        const nextProgress = fromProgress + (1 - fromProgress) * eased;
        const nextSpin = (fromSpin + eased * 120) % 360;
        progressRef.current = nextProgress;
        spinDegRef.current = nextSpin;
        setProgress(nextProgress);
        setSpinDeg(nextSpin);
        if (t < 1) {
          frameId = requestAnimationFrame(tick);
        } else {
          progressRef.current = 1;
          spinDegRef.current = 0;
          setProgress(1);
          setSpinDeg(0);
          setPhase("done");
        }
      };
      frameId = requestAnimationFrame(tick);
    } else if (phase === "done") {
      timerId = setTimeout(() => {
        if (cancelled) return;
        progressRef.current = 0;
        spinDegRef.current = 0;
        setProgress(0);
        setSpinDeg(0);
        setPhase("idle");
      }, DONE_HOLD_MS);
    }

    return () => {
      cancelled = true;
      if (frameId !== null && hasRaf) cancelAnimationFrame(frameId);
      if (timerId !== null) clearTimeout(timerId);
    };
  }, [phase]);

  const handleFocus = useCallback((event: unknown) => {
    setPointerFocused(isPointerOnlyFocus(event));
  }, []);
  const handleBlur = useCallback(() => {
    setPointerFocused(false);
  }, []);

  const palette = paletteFor(theme);
  const ringVisible = phase !== "idle";
  const ringSize = compact ? HIT : 32;
  const half = ringSize / 2;
  const ringColor = palette.readableAccent;
  const iconColor = ringVisible ? ringColor : (styles.iconText?.color ?? theme.colors.foregroundMuted);
  const iconName = phase === "done" ? "Check" : "RefreshCw";
  const ring = ringHalfRotations(progress);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={refreshing ? "Refreshing" : "Refresh"}
      accessibilityHint="Shortcut: R"
      accessibilityState={{ disabled: refreshing, busy: refreshing }}
      aria-busy={refreshing}
      disabled={refreshing}
      onPress={onPress}
      onFocus={handleFocus}
      onBlur={handleBlur}
      hitSlop={6}
      testID="mux-refresh-button"
      style={({ pressed, hovered, focused }: WebPressableState) => [
        styles.iconButton,
        { position: "relative" as const },
        hovered && !refreshing && styles.surfaceHovered,
        focused && !pointerFocused && !refreshing && !ringVisible && styles.focused,
        pressed && !refreshing && styles.iconButtonPressed,
      ]}
    >
      {ringVisible ? (
        <View
          accessibilityElementsHidden
          importantForAccessibility="no"
          pointerEvents="none"
          testID="mux-refresh-ring"
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            width: ringSize,
            height: ringSize,
            borderRadius: half,
          }}
        >
          {/* Subtle track guide behind the active arc */}
          <View
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              width: ringSize,
              height: ringSize,
              borderRadius: half,
              borderWidth: RING_STROKE,
              borderColor: palette.borderControl,
              opacity: 0.35,
            }}
          />
          {ring.complete ? (
            <View
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: ringSize,
                height: ringSize,
                borderRadius: half,
                borderWidth: RING_STROKE,
                borderColor: ringColor,
              }}
            />
          ) : (
            <>
              {ring.showRight ? (
                <View
                  style={{
                    position: "absolute",
                    top: 0,
                    left: half,
                    width: half,
                    height: ringSize,
                    overflow: "hidden",
                  }}
                >
                  <View
                    style={{
                      position: "absolute",
                      top: 0,
                      left: -half,
                      width: ringSize,
                      height: ringSize,
                      borderRadius: half,
                      borderWidth: RING_STROKE,
                      borderColor: "transparent",
                      borderTopColor: ringColor,
                      borderRightColor: ringColor,
                      transform: [{ rotate: `${ring.rightDeg}deg` }],
                    }}
                  />
                </View>
              ) : null}
              {ring.showLeft ? (
                <View
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: half,
                    height: ringSize,
                    overflow: "hidden",
                  }}
                >
                  <View
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: ringSize,
                      height: ringSize,
                      borderRadius: half,
                      borderWidth: RING_STROKE,
                      borderColor: "transparent",
                      borderBottomColor: ringColor,
                      borderLeftColor: ringColor,
                      transform: [{ rotate: `${ring.leftDeg}deg` }],
                    }}
                  />
                </View>
              ) : null}
            </>
          )}
        </View>
      ) : null}
      <View
        accessibilityElementsHidden
        importantForAccessibility="no"
        style={
          phase === "refreshing" || phase === "closing"
            ? { transform: [{ rotate: `${spinDeg}deg` }] }
            : undefined
        }
      >
        <Icon name={iconName} size={size} color={iconColor} />
      </View>
    </Pressable>
  );
}
