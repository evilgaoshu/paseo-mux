import { useEffect, useRef } from "react";
import { useAgent, useRpc, type PluginComposerPillItemProps } from "@getpaseo/plugin/client";
import { muxPaneSeenRpc } from "../shared/rpc.js";
import { useAppForeground } from "./ui/hooks.js";

/** Renew active-viewer leases well before the server's 45 s TTL expires. */
export const CHAT_VIEWER_RENEW_MS = 20_000;

let nextViewerSeq = 0;

function createViewerId(): string {
  nextViewerSeq += 1;
  return `v-${nextViewerSeq}-${Math.random().toString(36).slice(2, 10)}`;
}

const selectProvider = (agent: { provider: string }) => agent.provider;

/**
 * Invisible composer pill item mounted on visible agent tabs (Paseo >= 0.20).
 * For `mux-*` chats while the app is in the foreground, clears `finishedUnseen` and maintains a
 * server-side active-viewer lease so completions while the user is already viewing the chat are not
 * marked unseen. Releases the lease on unmount or when the app moves to the background.
 */
export function MuxChatViewer({ agentId }: PluginComposerPillItemProps) {
  const provider = useAgent(agentId, selectProvider);
  const foreground = useAppForeground();
  const markSeen = useRpc(muxPaneSeenRpc);
  const viewerIdRef = useRef<string | null>(null);
  if (viewerIdRef.current === null) viewerIdRef.current = createViewerId();

  const isMuxAgent = typeof provider === "string" && provider.startsWith("mux-");
  const active = Boolean(agentId) && isMuxAgent && foreground;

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
