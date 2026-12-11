import { useEffect, useRef, useState } from "react";
import { Platform } from "react-native";
import { useAgent, useRpc, type PluginComposerPillItemProps } from "@getpaseo/plugin/client";
import { muxPaneSeenRpc } from "../shared/rpc.js";
import { useAppForeground } from "./ui/hooks.js";
import { markAgentViewed } from "./viewed-agents.js";

/** Renew active-viewer leases well before the server's 45 s TTL expires. */
export const CHAT_VIEWER_RENEW_MS = 20_000;
/**
 * No keyboard, pointer, wheel or touch input in the focused desktop/web window for this long: the open chat stops
 * counting as viewed (a window left focused while the user stepped away). Any input counts as viewing again.
 */
export const CHAT_VIEWER_IDLE_MS = 5 * 60_000;
/**
 * How often window focus and idleness are re-checked. Needed for focus too: once focus is inside an embedded frame
 * (an iframe or Electron `<webview>`), leaving the app sends this window no further `blur`.
 */
export const CHAT_VIEWER_ATTENTION_CHECK_MS = 10_000;

/** Input that shows someone is at the window. Listened to in the capture phase, so a handler stopping it can't hide it. */
const ACTIVITY_EVENTS = ["keydown", "pointerdown", "pointermove", "wheel", "touchstart"] as const;
type AttentionEvent = "focus" | "blur" | (typeof ACTIVITY_EVENTS)[number];
const ACTIVITY_LISTENER_OPTIONS = { capture: true, passive: true } as const;

interface FocusDocument {
  hasFocus?(): boolean;
}

interface FocusWindow {
  addEventListener?(type: AttentionEvent, listener: () => void, options?: { capture?: boolean; passive?: boolean }): void;
  removeEventListener?(type: AttentionEvent, listener: () => void, options?: { capture?: boolean; passive?: boolean }): void;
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
 * never delivers DOM input events, so treating it as a window would idle a mobile chat out after
 * {@link CHAT_VIEWER_IDLE_MS} and release its lease while the user is reading it.
 */
function getAttentionDocument(): FocusDocument | undefined {
  if (Platform?.OS !== "web") return undefined;
  const doc = getFocusDocument();
  return typeof doc?.hasFocus === "function" ? doc : undefined;
}

/**
 * Whether someone is attending the desktop/web window: it has focus (embedded frames included) and got input within
 * {@link CHAT_VIEWER_IDLE_MS}. Always true off web (React Native), where `useAppForeground()` and the OS screen lock
 * cover the same ground.
 *
 * The {@link CHAT_VIEWER_ATTENTION_CHECK_MS} check only runs while the window is attended: once it is blurred or idle
 * nothing needs polling, and `focus` or any input re-checks at once and restarts it.
 */
function useWindowAttended(): boolean {
  const [attended, setAttended] = useState(() => {
    const doc = getAttentionDocument();
    return doc ? isWindowFocused(doc) : true;
  });
  useEffect(() => {
    const doc = getAttentionDocument();
    if (!doc) return;
    const win = getFocusWindow();
    let focused = isWindowFocused(doc);
    let idle = false;
    let lastInputAt = Date.now();
    let timer: ReturnType<typeof setInterval> | null = null;
    // Publish, then run the periodic check exactly while attended: `timer !== null` <=> `focused && !idle`.
    const update = () => {
      const isAttended = focused && !idle;
      setAttended(isAttended);
      if (isAttended && timer === null) {
        timer = setInterval(recheck, CHAT_VIEWER_ATTENTION_CHECK_MS);
      } else if (!isAttended && timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    const recheck = () => {
      focused = isWindowFocused(doc);
      idle = Date.now() - lastInputAt >= CHAT_VIEWER_IDLE_MS;
      update();
    };
    const onFocus = () => {
      focused = true;
      idle = false;
      lastInputAt = Date.now();
      update();
    };
    // Focus moving into an embedded frame (a plugin HTML frame or Mermaid diagram in the chat, a desktop browser tab)
    // blurs the window too, while the document keeps focus: ask the document instead of assuming the app was left.
    const onBlur = () => {
      focused = isWindowFocused(doc);
      update();
    };
    // Hot path (pointermove): while the check runs the window is attended and the timestamp is all that changes.
    // Otherwise the window was blurred or idle: input ends idleness, and asking the document catches focus that came
    // back without a `focus` event on this window (the user clicked straight into an embedded frame).
    const onInput = () => {
      lastInputAt = Date.now();
      if (timer !== null) return;
      focused = isWindowFocused(doc);
      idle = false;
      update();
    };
    update();
    win?.addEventListener?.("focus", onFocus);
    win?.addEventListener?.("blur", onBlur);
    for (const type of ACTIVITY_EVENTS) win?.addEventListener?.(type, onInput, ACTIVITY_LISTENER_OPTIONS);
    return () => {
      if (timer !== null) clearInterval(timer);
      timer = null;
      win?.removeEventListener?.("focus", onFocus);
      win?.removeEventListener?.("blur", onBlur);
      for (const type of ACTIVITY_EVENTS) win?.removeEventListener?.(type, onInput, ACTIVITY_LISTENER_OPTIONS);
    };
  }, []);
  return attended;
}

let nextViewerSeq = 0;

function createViewerId(): string {
  nextViewerSeq += 1;
  return `v-${nextViewerSeq}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * `PluginAgentSnapshot` in `@getpaseo/plugin@0.20` omits `archivedAt`, while Paseo hosts may
 * either omit archived agents from the client store (`useAgent` returns `null`) or carry
 * `archivedAt` on the snapshot at runtime. Accepting `archivedAt` optionally satisfies both
 * TypeScript and runtime gating, and returning a boolean primitive avoids allocating a new
 * object on every render.
 */
const selectIsLiveMuxAgent = (agent: { provider: string; archivedAt?: string | null }): boolean =>
  typeof agent.provider === "string" && agent.provider.startsWith("mux-") && !agent.archivedAt;

/**
 * Inner viewer mounted only for unarchived `mux-*` chats. Keeps foreground/window-focus
 * listeners, viewed-agent marks, and `mux.pane.seen` RPCs off non-Mux and archived chats.
 */
function MuxChatViewerActive({ agentId }: { agentId: string }) {
  const foreground = useAppForeground();
  const attended = useWindowAttended();
  const markSeen = useRpc(muxPaneSeenRpc);
  const viewerIdRef = useRef<string | null>(null);
  if (viewerIdRef.current === null) viewerIdRef.current = createViewerId();
  /** Numbers this viewer's messages so the daemon applies them in order (an acquire and a release can overtake). */
  const seqRef = useRef(0);

  const active = foreground && attended;

  useEffect(() => {
    if (!active) return;
    // The overview masks `finishedUnseen` for viewed agents at read time, so no stale overview response
    // (one computed before the daemon handled `mux.pane.seen`) can bring the badge back while the chat is open.
    const releaseViewed = markAgentViewed(agentId);
    const viewerId = viewerIdRef.current!;
    const send = (viewing: boolean) => {
      seqRef.current += 1;
      try {
        void Promise.resolve(markSeen({ agentId, viewing, viewerId, seq: seqRef.current })).catch(() => undefined);
      } catch {
        // Older daemons without `mux.pane.seen`: ignore cleanly.
      }
    };
    send(true);
    const timer = setInterval(() => send(true), CHAT_VIEWER_RENEW_MS);
    return () => {
      clearInterval(timer);
      releaseViewed();
      send(false);
    };
  }, [active, agentId, markSeen]);

  return null;
}

/**
 * Invisible composer pill item mounted on visible agent tabs (Paseo >= 0.20).
 * For unarchived `mux-*` chats while the app is in the foreground and the window is focused and not idle,
 * hides `finishedUnseen` for the chat in this client's overview (see `viewed-agents.ts`) and maintains a server-side
 * active-viewer lease so completions while the user is already viewing the chat are not marked
 * unseen. Releases the lease on unmount, blur, idle, or when the app moves to the background.
 */
export function MuxChatViewer({ agentId }: PluginComposerPillItemProps) {
  const isLiveMuxAgent = useAgent(agentId, selectIsLiveMuxAgent);
  if (!agentId || !isLiveMuxAgent) return null;
  return <MuxChatViewerActive agentId={agentId} />;
}
