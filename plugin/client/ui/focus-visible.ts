type InputModality = "keyboard" | "pointer";

interface ModalityWindow {
  addEventListener?(
    type: "keydown" | "pointerdown" | "mousedown" | "touchstart",
    listener: (event: unknown) => void,
    options?: { capture?: boolean; passive?: boolean },
  ): void;
  removeEventListener?(
    type: "keydown" | "pointerdown" | "mousedown" | "touchstart",
    listener: (event: unknown) => void,
    options?: { capture?: boolean; passive?: boolean },
  ): void;
}

const CAPTURE_PASSIVE = { capture: true, passive: true } as const;

let lastInputModality: InputModality | null = null;
let lastFocusWasPointer = false;
let detachModalityListeners: (() => void) | null = null;

function isKeyboardFocusKey(event: unknown): boolean {
  const key = (event as { key?: unknown } | undefined)?.key;
  if (typeof key !== "string") return true;
  // Dismissing a sheet with Escape after opening it by pointer should not flip pointer mode into keyboard mode.
  return key !== "Escape" && key !== "Control" && key !== "Shift" && key !== "Alt" && key !== "Meta";
}

/** Lazily attaches passive capture listeners on web `window` to distinguish pointer vs keyboard focus. */
export function ensureModalityListeners(): void {
  if (detachModalityListeners) return;
  const win = (globalThis as { window?: ModalityWindow }).window;
  if (typeof win?.addEventListener !== "function") return;
  const onPointer = () => {
    lastInputModality = "pointer";
  };
  const onKeyDown = (event: unknown) => {
    if (isKeyboardFocusKey(event)) {
      lastInputModality = "keyboard";
      lastFocusWasPointer = false;
    }
  };
  win.addEventListener("pointerdown", onPointer, CAPTURE_PASSIVE);
  win.addEventListener("mousedown", onPointer, CAPTURE_PASSIVE);
  win.addEventListener("touchstart", onPointer, CAPTURE_PASSIVE);
  win.addEventListener("keydown", onKeyDown, CAPTURE_PASSIVE);
  detachModalityListeners = () => {
    win.removeEventListener?.("pointerdown", onPointer, CAPTURE_PASSIVE);
    win.removeEventListener?.("mousedown", onPointer, CAPTURE_PASSIVE);
    win.removeEventListener?.("touchstart", onPointer, CAPTURE_PASSIVE);
    win.removeEventListener?.("keydown", onKeyDown, CAPTURE_PASSIVE);
    detachModalityListeners = null;
  };
}

/**
 * True when a web `focus` event came from pointer interaction (including modal focus restoration after a mouse click)
 * rather than keyboard navigation, so focus outlines stay strictly keyboard-only (`:focus-visible`).
 */
export function isPointerOnlyFocus(event: unknown): boolean {
  ensureModalityListeners();
  const ev = event as
    | { target?: { matches?: (selector: string) => boolean }; currentTarget?: { matches?: (selector: string) => boolean } }
    | undefined;
  const target = typeof ev?.target?.matches === "function"
    ? ev.target
    : typeof ev?.currentTarget?.matches === "function"
      ? ev.currentTarget
      : undefined;
  if (target) {
    try {
      if (!target.matches?.(":focus-visible")) return true;
    } catch {
      // Ignore selector errors on non-standard targets.
    }
  }
  return lastInputModality === "pointer";
}

/** Records a `Pressable` focus event and returns true if focus came from pointer interaction only. */
export function recordFocusEvent(event: unknown): boolean {
  const pointerOnly = isPointerOnlyFocus(event);
  lastFocusWasPointer = pointerOnly;
  return pointerOnly;
}

/** Clears transient pointer-focus suppression on blur. */
export function recordBlurEvent(): void {
  lastFocusWasPointer = false;
}

/**
 * True when the currently focused control should suppress its visual focus outline (pointer click or modal
 * focus restoration after pointer dismissal). Always false for keyboard navigation and non-DOM unit tests
 * unless a pointer focus event was recorded.
 */
export function isFocusOutlineSuppressed(): boolean {
  ensureModalityListeners();
  if (lastFocusWasPointer || lastInputModality === "pointer") return true;
  const doc = (globalThis as { document?: { activeElement?: { matches?: (selector: string) => boolean } } }).document;
  const active = doc?.activeElement;
  if (typeof active?.matches === "function") {
    try {
      if (!active.matches(":focus-visible")) return true;
    } catch {
      // Ignore selector errors on non-standard targets.
    }
  }
  return false;
}

/** Test-only reset for shared pointer/keyboard modality state. */
export function resetInputModalityForTests(): void {
  lastInputModality = null;
  lastFocusWasPointer = false;
  detachModalityListeners?.();
}
