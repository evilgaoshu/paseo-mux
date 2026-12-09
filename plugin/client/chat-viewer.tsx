import { useEffect, useRef, useState } from "react";
import { useAgent, useRpc, type PluginComposerPillItemProps } from "@getpaseo/plugin/client";
import { muxPaneSeenRpc } from "../shared/rpc.js";
import { useAppForeground } from "./ui/hooks.js";

/** Renew active-viewer leases well before the server's 45 s TTL expires. */
export const CHAT_VIEWER_RENEW_MS = 20_000;

interface FocusDocument {
  hasFocus?(): boolean;
}

interface FocusWindow {
  addEventListener?(type: "focus" | "blur", listener: () => void): void;
  removeEventListener?(type: "focus" | "blur", listener: () => void): void;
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
 */
export function isWindowFocused(doc: FocusDocument | undefined = getFocusDocument()): boolean {
  return typeof doc?.hasFocus === "function" ? Boolean(doc.hasFocus()) : true;
}

/** Tracks desktop/web window focus so an unfocused desktop window does not hold an active-viewer lease. */
function useWindowFocused(): boolean {
  const [focused, setFocused] = useState(() => isWindowFocused());
  useEffect(() => {
    const win = getFocusWindow();
    const doc = getFocusDocument();
    if (!win?.addEventListener && typeof doc?.hasFocus !== "function") return;
    const onFocus = () => setFocused(true);
    const onBlur = () => setFocused(false);
    setFocused(isWindowFocused(doc));
    win?.addEventListener?.("focus", onFocus);
    win?.addEventListener?.("blur", onBlur);
    return () => {
      win?.removeEventListener?.("focus", onFocus);
      win?.removeEventListener?.("blur", onBlur);
    };
  }, []);
  return focused;
}

let nextViewerSeq = 0;

function createViewerId(): string {
  nextViewerSeq += 1;
  return `v-${nextViewerSeq}-${Math.random().toString(36).slice(2, 10)}`;
}

const selectProvider = (agent: { provider: string }) => agent.provider;

/**
 * Invisible composer pill item mounted on visible agent tabs (Paseo >= 0.20).
 * For `mux-*` chats while the app is in the foreground and the window is focused, clears `finishedUnseen`
 * and maintains a server-side active-viewer lease so completions while the user is already viewing the chat
 * are not marked unseen. Releases the lease on unmount, blur, or when the app moves to the background.
 */
export function MuxChatViewer({ agentId }: PluginComposerPillItemProps) {
  const provider = useAgent(agentId, selectProvider);
  const foreground = useAppForeground();
  const focused = useWindowFocused();
  const markSeen = useRpc(muxPaneSeenRpc);
  const viewerIdRef = useRef<string | null>(null);
  if (viewerIdRef.current === null) viewerIdRef.current = createViewerId();

  const isMuxAgent = typeof provider === "string" && provider.startsWith("mux-");
  const active = Boolean(agentId) && isMuxAgent && foreground && focused;

  useEffect(() => {
    if (!active) return;
    const viewerId = viewerIdRef.current!;
    const send = (viewing: boolean) => {
      try {
        void Promise.resolve(markSeen({ agentId, viewing, viewerId })).catch(() => undefined);
      } catch {
        // Older daemons without `mux.pane.seen`: ignore cleanly.
      }
    };
    send(true);
    const timer = setInterval(() => send(true), CHAT_VIEWER_RENEW_MS);
    return () => {
      clearInterval(timer);
      send(false);
    };
  }, [active, agentId, markSeen]);

  return null;
}
