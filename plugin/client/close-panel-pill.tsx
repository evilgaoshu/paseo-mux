import { useCallback, useEffect, useRef, useState } from "react";
import {
  useAgent,
  usePaseo,
  useRpc,
  type PluginComposerPillItemProps,
} from "@getpaseo/plugin/client";
import { ComposerPill } from "@getpaseo/plugin/client/ui";
import {
  ChatClosePanelResultKindSchema,
  muxChatClosePanelRpc,
  type TerminalOverlayStateWire,
} from "../shared/rpc.js";
import { errorMessage } from "./helpers.js";
import {
  refreshMuxAgentDetail,
  selectIsLiveMuxAgent,
  useMuxAgentDetail,
  useOptionalToast,
  type ToastApi,
} from "./home.js";

/** True when the chat's mirrored terminal overlay state warrants showing the Close panel button. */
export function needsClosePanel(overlay: TerminalOverlayStateWire | null | undefined): boolean {
  return overlay === "open" || overlay === "unknown";
}

interface ClosePanelUiState {
  readonly agentId: string;
  readonly status: "idle" | "closing" | "closed";
}

function showWarningToast(toast: ToastApi | null, message: string): void {
  if (typeof toast?.show === "function") {
    toast.show(message, { variant: "warning" });
  } else {
    toast?.error?.(message);
  }
}

function MuxClosePanelPillActive({ agentId }: { agentId: string }) {
  const detail = useMuxAgentDetail(agentId);
  const paseo = usePaseo();
  const closePanelRpc = useRpc(muxChatClosePanelRpc);
  const toast = useOptionalToast();

  const overlay = detail?.muxMeta?.terminalOverlay ?? null;
  const overlayActive = needsClosePanel(overlay);

  const [uiState, setUiState] = useState<ClosePanelUiState>({
    agentId,
    status: "idle",
  });
  const mountedRef = useRef(true);
  const activeAgentRef = useRef(agentId);
  const inFlightRef = useRef(false);
  const toastRef = useRef<ToastApi | null>(toast);
  activeAgentRef.current = agentId;
  toastRef.current = toast;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    inFlightRef.current = false;
    setUiState((prev) =>
      prev.agentId === agentId && prev.status === "idle" ? prev : { agentId, status: "idle" },
    );
  }, [agentId]);

  useEffect(() => {
    if (!overlayActive) {
      setUiState((prev) =>
        prev.agentId === agentId && prev.status === "closed" ? { agentId, status: "idle" } : prev,
      );
    }
  }, [agentId, overlayActive]);

  const handlePress = useCallback(() => {
    if (inFlightRef.current) return;
    if (typeof closePanelRpc !== "function") {
      const reason = "Close panel is unavailable";
      console.warn(`[mux] Close panel failed for ${agentId}: ${reason}`);
      toastRef.current?.error?.(`Close panel failed: ${reason}`);
      return;
    }
    inFlightRef.current = true;
    setUiState({ agentId, status: "closing" });
    let pending: Promise<unknown>;
    try {
      pending = closePanelRpc({ agentId });
    } catch (error) {
      pending = Promise.reject(error);
    }
    void Promise.resolve(pending).then(
      (raw) => {
        if (!mountedRef.current || activeAgentRef.current !== agentId) return;
        inFlightRef.current = false;
        const payload =
          raw && typeof raw === "object"
            ? (raw as { result?: unknown; reason?: unknown })
            : null;
        const parsedResult = ChatClosePanelResultKindSchema.safeParse(payload?.result);
        const reason =
          typeof payload?.reason === "string" && payload.reason.trim() ? payload.reason.trim() : null;

        if (!parsedResult.success) {
          const fallback = reason ?? "unexpected response";
          console.warn(`[mux] Close panel failed for ${agentId}: ${fallback}`);
          setUiState({ agentId, status: "idle" });
          toastRef.current?.error?.(`Close panel failed: ${fallback}`);
          return;
        }

        switch (parsedResult.data) {
          case "closed":
          case "not_open":
            setUiState({ agentId, status: "closed" });
            refreshMuxAgentDetail(agentId, paseo);
            return;
          case "still_open": {
            setUiState({ agentId, status: "idle" });
            refreshMuxAgentDetail(agentId, paseo);
            const message =
              reason ??
              "Sent Esc, but the panel is still open. Click Close panel again if it needs another Esc, or close it in the terminal.";
            showWarningToast(toastRef.current, message);
            return;
          }
          case "unknown": {
            setUiState({ agentId, status: "idle" });
            refreshMuxAgentDetail(agentId, paseo);
            const message =
              reason ?? "Sent Esc, but the terminal screen could not be read; check the terminal.";
            showWarningToast(toastRef.current, message);
            return;
          }
          case "refused": {
            setUiState({ agentId, status: "idle" });
            refreshMuxAgentDetail(agentId, paseo);
            const message = reason ?? "Close panel was refused; check the terminal.";
            console.warn(`[mux] Close panel refused for ${agentId}: ${message}`);
            toastRef.current?.error?.(message);
            return;
          }
        }
      },
      (error) => {
        if (!mountedRef.current || activeAgentRef.current !== agentId) return;
        inFlightRef.current = false;
        const reason = errorMessage(error);
        console.warn(`[mux] Close panel failed for ${agentId}: ${reason}`);
        setUiState({ agentId, status: "idle" });
        toastRef.current?.error?.(`Close panel failed: ${reason}`);
      },
    );
  }, [agentId, closePanelRpc, paseo]);

  const current: ClosePanelUiState =
    uiState.agentId === agentId ? uiState : { agentId, status: "idle" };

  if (!overlayActive || current.status === "closed") return null;

  const isClosing = current.status === "closing";
  const label = isClosing ? "Closing…" : "Close panel";
  const title = isClosing
    ? "Closing panel in the terminal…"
    : overlay === "unknown"
      ? "Send Esc to close a panel that may be open in the terminal"
      : "Send Esc to close the open panel in the terminal";

  return (
    <ComposerPill
      icon="X"
      label={label}
      title={title}
      disabled={isClosing}
      onPress={handlePress}
    />
  );
}

/**
 * Composer pill shown when a live Mux chat has a terminal panel/overlay open (or unreadable).
 * Sends one guarded Esc via `mux.chat.close-panel` on click.
 * Exported as a plain function component (never `React.memo`).
 */
export function MuxClosePanelPill({ agentId, workspaceId }: PluginComposerPillItemProps) {
  const isLiveMuxAgent = useAgent(agentId, selectIsLiveMuxAgent);
  if (!agentId || !workspaceId || !isLiveMuxAgent) return null;
  return <MuxClosePanelPillActive agentId={agentId} />;
}
