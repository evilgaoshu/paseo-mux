import { useEffect, useRef, useState } from "react";
import * as reactNative from "react-native";

/**
 * No keyboard, pointer, wheel or touch input in the focused desktop/web window for this long: the window stops
 * counting as actively attended (pauses polling and releases active-viewer leases). Any input wakes it up at once.
 */
export const WINDOW_IDLE_MS = 5 * 60_000;

/**
 * How often desktop/web window focus and idleness are re-checked while the page is visible.
 * Needed in both directions for embedded cross-origin/sandboxed iframes and Electron `<webview>`s:
 * - Leaving the app from inside an embedded frame sends the outer window no `blur`.
 * - Returning focus directly into an embedded frame from another app sends the outer window no `focus` or input.
 */
export const WINDOW_ATTENTION_CHECK_MS = 10_000;

/** Input that shows someone is at the window. Listened to in the capture phase, so a handler stopping it can't hide it. */
export const WINDOW_ACTIVITY_EVENTS = ["keydown", "pointerdown", "pointermove", "wheel", "touchstart"] as const;
type AttentionEvent = "focus" | "blur" | (typeof WINDOW_ACTIVITY_EVENTS)[number];
const ACTIVITY_LISTENER_OPTIONS = { capture: true, passive: true } as const;

export interface FocusDocument {
  hasFocus?(): boolean;
  visibilityState?: string;
  addEventListener?(type: "visibilitychange", listener: () => void): void;
  removeEventListener?(type: "visibilitychange", listener: () => void): void;
}

export interface FocusWindow {
  addEventListener?(type: AttentionEvent, listener: () => void, options?: { capture?: boolean; passive?: boolean }): void;
  removeEventListener?(type: AttentionEvent, listener: () => void, options?: { capture?: boolean; passive?: boolean }): void;
}

function getPlatformOS(): string | undefined {
  try {
    const platform = (reactNative as { Platform?: { OS?: string } }).Platform;
    return typeof platform?.OS === "string" ? platform.OS : undefined;
  } catch {
    return undefined;
  }
}

function getFocusDocument(): FocusDocument | undefined {
  return (globalThis as { document?: FocusDocument }).document;
}

function getFocusWindow(): FocusWindow | undefined {
  return (globalThis as { window?: FocusWindow }).window;
}

/**
 * True when the desktop/web window has OS focus, or on platforms without `document.hasFocus()`
 * (React Native mobile, where `useAppForeground()` already tracks active/inactive/background).
 * `hasFocus()` stays true while focus is inside a frame embedded in the window.
 */
export function isWindowFocused(doc: FocusDocument | undefined = getFocusDocument()): boolean {
  return typeof doc?.hasFocus === "function" ? Boolean(doc.hasFocus()) : true;
}

/**
 * The document whose focus and input decide attention: only on web (desktop browser / Electron) with
 * `document.hasFocus()`. React Native (Hermes) can carry a `window`/`document` polyfill with `addEventListener` that
 * never delivers DOM input events, so treating it as a window would stall mobile polling or idle a mobile chat out
 * after {@link WINDOW_IDLE_MS}.
 */
export function getAttentionDocument(): FocusDocument | undefined {
  if (getPlatformOS() !== "web") return undefined;
  const doc = getFocusDocument();
  return typeof doc?.hasFocus === "function" ? doc : undefined;
}

interface AttentionSubscriber {
  enabled: boolean;
  notify: (attended: boolean) => void;
}

interface AttentionController {
  readonly doc: FocusDocument;
  readonly isAttended: () => boolean;
  readonly setSubscriberEnabled: (sub: AttentionSubscriber, enabled: boolean) => void;
  readonly syncTimer: () => void;
  readonly detach: () => void;
}

const subscribers = new Set<AttentionSubscriber>();
let controller: AttentionController | null = null;

function createController(doc: FocusDocument): AttentionController {
  const win = getFocusWindow();
  let focused = isWindowFocused(doc);
  let idle = false;
  let visible = doc.visibilityState !== "hidden";
  let lastInputAt = Date.now();
  let currentAttended = visible && focused && !idle;
  let timer: ReturnType<typeof setInterval> | null = null;

  const anySubscriberEnabled = (): boolean => {
    for (const sub of subscribers) {
      if (sub.enabled) return true;
    }
    return false;
  };

  const syncTimer = () => {
    const pageVisible = visible && anySubscriberEnabled();
    // Run the lightweight `document.hasFocus()` check only while visible and either:
    // - attended (`focused && !idle`): detects idleness and leaving the app from inside an embedded frame (no `blur`), or
    // - blurred (`!focused`): detects focus returning directly into a cross-origin/sandboxed iframe (no `focus` or outer
    //   input events), without sending any RPCs while unfocused.
    // Stop the timer whenever hidden/backgrounded or idle while focused (`focused && idle`).
    const shouldCheck = pageVisible && (!focused || !idle);
    if (shouldCheck && timer === null) {
      timer = setInterval(recheck, WINDOW_ATTENTION_CHECK_MS);
    } else if (!shouldCheck && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const publish = () => {
    const nextAttended = visible && focused && !idle;
    if (nextAttended !== currentAttended) {
      currentAttended = nextAttended;
      for (const sub of subscribers) sub.notify(nextAttended);
    }
    syncTimer();
  };

  const recheck = () => {
    const wasFocused = focused;
    focused = isWindowFocused(doc);
    if (!wasFocused && focused) {
      // Focus returned (e.g. directly into an embedded cross-origin iframe): treat as fresh activity even if the
      // window was blurred for longer than `WINDOW_IDLE_MS`.
      lastInputAt = Date.now();
      idle = false;
    } else {
      idle = Date.now() - lastInputAt >= WINDOW_IDLE_MS;
    }
    publish();
  };

  const onFocus = () => {
    focused = true;
    idle = false;
    lastInputAt = Date.now();
    publish();
  };

  // Focus moving into an embedded frame (a plugin HTML frame or Mermaid diagram in the chat, a desktop browser tab)
  // blurs the window too, while the document keeps focus: ask the document instead of assuming the app was left.
  const onBlur = () => {
    focused = isWindowFocused(doc);
    publish();
  };

  // Returning to a hidden tab/window can land focus straight inside an iframe without firing `window` `focus`.
  const onVisibilityChange = () => {
    const wasVisible = visible;
    visible = doc.visibilityState !== "hidden";
    if (!visible) {
      publish();
      return;
    }
    const wasFocused = focused;
    focused = isWindowFocused(doc);
    if (focused && (!wasFocused || !wasVisible)) {
      lastInputAt = Date.now();
      idle = false;
    }
    publish();
  };

  // Hot path (pointermove): while attended (`focused && !idle`), only the idle timestamp changes.
  // Otherwise the window was blurred or idle: input ends idleness and re-checks `document.hasFocus()`.
  const onInput = () => {
    lastInputAt = Date.now();
    if (focused && !idle) return;
    focused = isWindowFocused(doc);
    if (focused) idle = false;
    publish();
  };

  win?.addEventListener?.("focus", onFocus);
  win?.addEventListener?.("blur", onBlur);
  doc.addEventListener?.("visibilitychange", onVisibilityChange);
  for (const type of WINDOW_ACTIVITY_EVENTS) win?.addEventListener?.(type, onInput, ACTIVITY_LISTENER_OPTIONS);
  syncTimer();

  return {
    doc,
    isAttended: () => currentAttended,
    setSubscriberEnabled: (sub, enabled) => {
      const wasAnyEnabled = anySubscriberEnabled();
      sub.enabled = enabled;
      const nowAnyEnabled = anySubscriberEnabled();
      if (!wasAnyEnabled && nowAnyEnabled) {
        visible = doc.visibilityState !== "hidden";
        focused = isWindowFocused(doc);
        if (focused) {
          lastInputAt = Date.now();
          idle = false;
        }
        publish();
      } else {
        syncTimer();
      }
    },
    syncTimer,
    detach: () => {
      if (timer !== null) clearInterval(timer);
      timer = null;
      win?.removeEventListener?.("focus", onFocus);
      win?.removeEventListener?.("blur", onBlur);
      doc.removeEventListener?.("visibilitychange", onVisibilityChange);
      for (const type of WINDOW_ACTIVITY_EVENTS) win?.removeEventListener?.(type, onInput, ACTIVITY_LISTENER_OPTIONS);
    },
  };
}

function subscribeWindowAttention(doc: FocusDocument, sub: AttentionSubscriber, initialEnabled: boolean): () => void {
  if (!controller || controller.doc !== doc) {
    controller?.detach();
    sub.enabled = initialEnabled;
    subscribers.add(sub);
    controller = createController(doc);
  } else {
    sub.enabled = false;
    subscribers.add(sub);
    if (initialEnabled) controller.setSubscriberEnabled(sub, true);
  }
  return () => {
    subscribers.delete(sub);
    if (subscribers.size === 0) {
      controller?.detach();
      controller = null;
    } else {
      controller?.syncTimer();
    }
  };
}

/**
 * Whether someone is actively attending the desktop/web window: it has OS focus (embedded frames included) and received
 * input within {@link WINDOW_IDLE_MS}. Always true off web (React Native mobile), where `useAppForeground()` and the
 * OS screen lock cover the same ground.
 *
 * Shares a single set of platform listeners and at most one lightweight `document.hasFocus()` timer across all mounted
 * callers. Pass `enabled = false` while backgrounded/hidden so no timer runs off-screen.
 */
export function useWindowAttention(enabled = true): boolean {
  const [attended, setAttended] = useState(() => {
    const doc = getAttentionDocument();
    return doc ? doc.visibilityState !== "hidden" && isWindowFocused(doc) : true;
  });
  const subRef = useRef<AttentionSubscriber | null>(null);
  const initialEnabledRef = useRef(enabled);
  initialEnabledRef.current = enabled;

  useEffect(() => {
    const doc = getAttentionDocument();
    if (!doc) {
      setAttended(true);
      return;
    }
    const sub: AttentionSubscriber = { enabled: initialEnabledRef.current, notify: setAttended };
    subRef.current = sub;
    const unsubscribe = subscribeWindowAttention(doc, sub, initialEnabledRef.current);
    setAttended(controller ? controller.isAttended() : doc.visibilityState !== "hidden" && isWindowFocused(doc));
    return () => {
      subRef.current = null;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    const sub = subRef.current;
    if (!sub || !controller) return;
    if (sub.enabled !== enabled) {
      controller.setSubscriberEnabled(sub, enabled);
    }
  }, [enabled]);

  const liveDoc = getAttentionDocument();
  return liveDoc ? attended && liveDoc.visibilityState !== "hidden" && isWindowFocused(liveDoc) : true;
}
