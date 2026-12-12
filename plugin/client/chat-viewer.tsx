import { useEffect, useRef } from "react";
import { useAgent, usePaseo, useRpc, type PluginComposerPillItemProps } from "@getpaseo/plugin/client";
import { boundTerminalIdOf, remoteHostOf, type RemoteAgentSnapshot } from "../shared/remote.js";
import { muxPaneSeenRpc } from "../shared/rpc.js";
import { publishCrossHostView, releaseCrossHostView, setLocalHostId } from "./cross-host-viewer.js";
import { useAppForeground } from "./ui/hooks.js";
import {
  isWindowFocused,
  useWindowAttention,
  WINDOW_ATTENTION_CHECK_MS,
  WINDOW_IDLE_MS,
} from "./ui/window-focus.js";
import { markAgentViewed } from "./viewed-agents.js";

/** Renew active-viewer leases well before the server's 45 s TTL expires. */
export const CHAT_VIEWER_RENEW_MS = 20_000;
/**
 * No keyboard, pointer, wheel or touch input in the focused desktop/web window for this long: the open chat stops
 * counting as viewed (a window left focused while the user stepped away). Any input counts as viewing again.
 */
export const CHAT_VIEWER_IDLE_MS = WINDOW_IDLE_MS;
/**
 * How often window focus and idleness are re-checked while visible. Needed for embedded frames in both directions:
 * leaving the app from inside an iframe sends no `blur`, and returning directly into a cross-origin/sandboxed iframe
 * sends no `focus` or outer DOM input.
 */
export const CHAT_VIEWER_ATTENTION_CHECK_MS = WINDOW_ATTENTION_CHECK_MS;

export { isWindowFocused };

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

interface AgentRefSnapshot extends RemoteAgentSnapshot {
  readonly status?: string | null;
}

function localTerminalIdFromSnapshot(snapshot: AgentRefSnapshot | null | undefined): string | null {
  const tid = boundTerminalIdOf(snapshot);
  return tid && remoteHostOf(tid) === null ? tid : null;
}

/**
 * Inner viewer mounted only for unarchived `mux-*` chats. Keeps foreground/window-focus
 * listeners, viewed-agent marks, and `mux.pane.seen` RPCs off non-Mux and archived chats.
 */
function MuxChatViewerActive({
  agentId,
  host,
}: {
  agentId: string;
  host?: { readonly id: string; readonly label?: string };
}) {
  const foreground = useAppForeground();
  const attended = useWindowAttention(foreground);
  const markSeen = useRpc(muxPaneSeenRpc);
  const paseo = usePaseo();
  const viewerIdRef = useRef<string | null>(null);
  if (viewerIdRef.current === null) viewerIdRef.current = createViewerId();
  /** Numbers this viewer's messages so the daemon applies them in order (an acquire and a release can overtake). */
  const seqRef = useRef(0);
  const paseoRef = useRef(paseo);
  paseoRef.current = paseo;
  const hostLabelRef = useRef<string | null>(host?.label ?? null);
  hostLabelRef.current = host?.label ?? null;

  const hostId = host?.id ?? "";
  const active = foreground && attended;

  useEffect(() => {
    if (hostId) setLocalHostId(hostId);
    if (!active) return;
    // The overview masks `finishedUnseen` for viewed agents at read time, so no stale overview response
    // (one computed before the daemon handled `mux.pane.seen`) can bring the badge back while the chat is open.
    const releaseViewed = markAgentViewed(agentId);
    const viewerId = viewerIdRef.current!;

    let localTerminalId: string | null = null;
    let settled = false;
    let unsubscribeAgent: (() => void) | null = null;

    const publishRemote = (kind: "heartbeat" | "update") => {
      if (!hostId) return;
      publishCrossHostView(kind, {
        hostId,
        hostLabel: hostLabelRef.current,
        agentId,
        localTerminalId,
        viewerId,
        settled,
      });
    };

    const applySnapshot = (snapshot: AgentRefSnapshot | null | undefined, notify: boolean) => {
      if (!snapshot) return;
      const nextTid = localTerminalIdFromSnapshot(snapshot);
      const nextSettled = snapshot.status === "idle";
      const tidChanged = nextTid !== null && nextTid !== localTerminalId;
      const becameSettled = nextSettled && !settled;
      if (tidChanged) localTerminalId = nextTid;
      settled = nextSettled;
      if (!notify) return;
      if (becameSettled) publishRemote("heartbeat");
      else if (tidChanged) publishRemote("update");
    };

    try {
      const ref = (
        paseoRef.current as {
          agents?: {
            ref?: (id: string) => {
              current?: () => AgentRefSnapshot | null;
              subscribe?: (fn: (update: { kind?: string; agent?: AgentRefSnapshot }) => void) => () => void;
            };
          };
        } | null
      )?.agents?.ref?.(agentId);
      if (typeof ref?.current === "function") {
        applySnapshot(ref.current(), false);
      }
      if (typeof ref?.subscribe === "function") {
        unsubscribeAgent = ref.subscribe((update) => {
          if (update?.kind === "upsert" && update.agent) {
            applySnapshot(update.agent, true);
          }
        });
      }
    } catch {
      // Best-effort snapshot/subscription: cross-host mapping still works via remote-open / useRemoteHosts.
    }

    const send = (viewing: boolean) => {
      seqRef.current += 1;
      try {
        void Promise.resolve(markSeen({ agentId, viewing, viewerId, seq: seqRef.current })).catch(() => undefined);
      } catch {
        // Older daemons without `mux.pane.seen`: ignore cleanly.
      }
      if (viewing) {
        publishRemote("heartbeat");
      }
    };
    send(true);
    const timer = setInterval(() => send(true), CHAT_VIEWER_RENEW_MS);
    return () => {
      clearInterval(timer);
      try {
        unsubscribeAgent?.();
      } catch {
        // Ignore teardown errors from host subscriptions.
      }
      releaseViewed();
      if (hostId) releaseCrossHostView(agentId, viewerId);
      send(false);
    };
  }, [active, agentId, markSeen, hostId]);

  return null;
}

/**
 * Invisible composer pill item mounted on visible agent tabs (Paseo >= 0.20).
 * For unarchived `mux-*` chats while the app is in the foreground and the window is focused and not idle,
 * hides `finishedUnseen` for the chat in this client's overview (see `viewed-agents.ts`) and maintains a server-side
 * active-viewer lease so completions while the user is already viewing the chat are not marked
 * unseen. Releases the lease on unmount, blur, idle, or when the app moves to the background.
 */
export function MuxChatViewer({ agentId, host }: PluginComposerPillItemProps) {
  const isLiveMuxAgent = useAgent(agentId, selectIsLiveMuxAgent);
  if (!agentId || !isLiveMuxAgent) return null;
  return <MuxChatViewerActive agentId={agentId} host={host} />;
}
