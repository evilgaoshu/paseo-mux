import { useCallback, useEffect, useRef, useState } from "react";
import { useAgent, useRpc, type PluginComposerPillItemProps } from "@getpaseo/plugin/client";
import { ComposerPill } from "@getpaseo/plugin/client/ui";
import { muxChatCurrentOpenRpc, muxChatCurrentRpc, type CurrentChatRefusal } from "../shared/current-chat.js";
import { errorMessage, OVERVIEW_SCREEN_ID } from "./helpers.js";
import { selectIsLiveMuxAgent, useMuxAgentDetail, useOptionalToast } from "./home.js";
import { nextJumpNonce } from "./shortcuts.js";
import { useAppForeground } from "./ui/base-hooks.js";

/** How often a visible read-only chat asks again whether its pane runs an agent (it may restart later, or exit). */
export const CURRENT_CHAT_POLL_MS = 5_000;

/** Why a click opened nothing. The pane is resolved again on click, so it can differ from what the pill showed. */
export function currentChatRefusalMessage(reason: CurrentChatRefusal | null | undefined): string {
  switch (reason) {
    case "unavailable":
      return "This pane no longer runs an agent to continue with.";
    case "not_readonly":
      return "This chat is still connected to its pane.";
    default:
      return "Couldn't check what runs in this pane. Try again.";
  }
}

type OpenScreen = PluginComposerPillItemProps["openScreen"];

function MuxCurrentChatPillReadOnly({ agentId, openScreen }: { agentId: string; openScreen: OpenScreen }) {
  const checkRpc = useRpc(muxChatCurrentRpc);
  const openRpc = useRpc(muxChatCurrentOpenRpc);
  const toast = useOptionalToast();
  const foreground = useAppForeground();
  const [harness, setHarness] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const latestRef = useRef({ checkRpc, openRpc, toast, openScreen });
  latestRef.current = { checkRpc, openRpc, toast, openScreen };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!foreground) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      // A failed check, or a daemon without this RPC, is unknown: offer nothing.
      const next = await Promise.resolve()
        .then(() => latestRef.current.checkRpc({ agentId }))
        .then((result) => result?.harness ?? null, () => null);
      if (stopped) return;
      setHarness(next);
      timer = setTimeout(() => void check(), CURRENT_CHAT_POLL_MS);
    };
    void check();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [agentId, foreground]);

  const handlePress = useCallback(() => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setOpening(true);
    void Promise.resolve()
      .then(() => latestRef.current.openRpc({ agentId }))
      .then(
        (result) => {
          if (!mountedRef.current) return;
          if (result?.agentId) {
            // Pills get no navigation of their own; the Mux screen opens the chat, as for "jump to next blocked".
            latestRef.current.openScreen({
              screenId: OVERVIEW_SCREEN_ID,
              params: { openAgentId: result.agentId, jump: nextJumpNonce() },
            });
            return;
          }
          setHarness(null);
          latestRef.current.toast?.error?.(currentChatRefusalMessage(result?.reason));
        },
        (error) => {
          if (mountedRef.current) latestRef.current.toast?.error?.(`Couldn't open the current chat: ${errorMessage(error)}`);
        },
      )
      .finally(() => {
        inFlightRef.current = false;
        if (mountedRef.current) setOpening(false);
      });
  }, [agentId]);

  if (!harness) return null;
  return (
    <ComposerPill
      icon="ArrowRight"
      label={opening ? "Opening…" : "Open current chat"}
      title={`This chat is read-only. Open the chat for the ${harness} session now in this pane.`}
      disabled={opening}
      onPress={handlePress}
    />
  );
}

function MuxCurrentChatPillActive({ agentId, openScreen }: { agentId: string; openScreen: OpenScreen }) {
  const detail = useMuxAgentDetail(agentId);
  if (detail?.muxMeta?.outcome !== "readonly") return null;
  return <MuxCurrentChatPillReadOnly key={agentId} agentId={agentId} openScreen={openScreen} />;
}

/**
 * Composer pill of a read-only Mux chat whose pane runs an agent again: opens that agent's chat. The server resolves
 * the pane on click, attaches a chat only if there is none yet, and writes nothing to the terminal.
 * Exported as a plain function component (never `React.memo`).
 */
export function MuxCurrentChatPill({ agentId, workspaceId, openScreen }: PluginComposerPillItemProps) {
  const isLiveMuxAgent = useAgent(agentId, selectIsLiveMuxAgent);
  if (!agentId || !workspaceId || !isLiveMuxAgent) return null;
  return <MuxCurrentChatPillActive agentId={agentId} openScreen={openScreen} />;
}
