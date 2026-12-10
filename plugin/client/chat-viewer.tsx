import { useEffect, useRef, useState } from "react";
import { useAgent, useRpc, type PluginComposerPillItemProps } from "@getpaseo/plugin/client";
import { muxPaneSeenRpc } from "../shared/rpc.js";
import { useAppForeground } from "./ui/hooks.js";
import { markAgentViewed } from "./viewed-agents.js";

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
  const focused = useWindowFocused();
  const markSeen = useRpc(muxPaneSeenRpc);
  const viewerIdRef = useRef<string | null>(null);
  if (viewerIdRef.current === null) viewerIdRef.current = createViewerId();

  const active = foreground && focused;

  useEffect(() => {
    if (!active) return;
    // The overview masks `finishedUnseen` for viewed agents at read time, so no stale overview response
    // (one computed before the daemon handled `mux.pane.seen`) can bring the badge back while the chat is open.
    const releaseViewed = markAgentViewed(agentId);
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
      releaseViewed();
      send(false);
    };
  }, [active, agentId, markSeen]);

  return null;
}

/**
 * Invisible composer pill item mounted on visible agent tabs (Paseo >= 0.20).
 * For unarchived `mux-*` chats while the app is in the foreground and the window is focused,
 * hides `finishedUnseen` for the chat in this client's overview (see `viewed-agents.ts`) and maintains a server-side
 * active-viewer lease so completions while the user is already viewing the chat are not marked
 * unseen. Releases the lease on unmount, blur, or when the app moves to the background.
 */
export function MuxChatViewer({ agentId }: PluginComposerPillItemProps) {
  const isLiveMuxAgent = useAgent(agentId, selectIsLiveMuxAgent);
  if (!agentId || !isLiveMuxAgent) return null;
  return <MuxChatViewerActive agentId={agentId} />;
}
