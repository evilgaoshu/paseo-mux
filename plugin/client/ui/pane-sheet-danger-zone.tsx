import { useCallback, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useIsMutating, useMutation } from "@tanstack/react-query";
import { muxAgentRestartRpc, muxChatReadyRpc, muxPaneCloseRpc } from "../../shared/rpc.js";
import { bindMuxChat } from "../actions.js";
import { backendLabel, backendOf, errorMessage, paneCloseToast } from "../helpers.js";
import type { FlatAgent } from "../view.js";
import { isFocusOutlineSuppressed, recordBlurEvent, recordFocusEvent } from "./focus-visible.js";
import { useMarkPaneSeen } from "./hooks.js";
import { Banner, Button } from "./primitives.js";
import { paletteFor, SPACE, type Navigation, type Styles, type Theme, type WebPressableState } from "./styles.js";

const CLOSE_PANE_WARNING =
  "This terminates the terminal process running in this pane and closes the tab if it is the last pane in the tab.";
const CLOSE_PANE_UNVERIFIED_FOLLOWUP =
  "Confirm again only if you are sure you still want to terminate this pane.";
const DEFAULT_STALE_ACTION_REASON =
  "Overview is reconnecting — wait for fresh data before restarting or closing this pane.";

function closePaneWarningText(
  agent: FlatAgent["agent"],
  remoteMachine: string | null,
  hasRemoteChat: boolean,
): string {
  if (!remoteMachine) return CLOSE_PANE_WARNING;
  const backend = backendLabel(backendOf(agent));
  const pidText = agent.pid ? ` (PID ${agent.pid})` : "";
  const base = `This terminates the process${pidText} on remote host ${remoteMachine} via ${backend} (verified live before closing) and closes the tab if it is the last pane.`;
  return hasRemoteChat ? `${base} Linked chats on ${remoteMachine}'s Paseo host are not archived.` : base;
}

type ClosePaneInput = boolean | { archiveChat: boolean; confirmUnverified?: boolean };

export function useRestartAgent(terminalId: string, navigation: Navigation, onChanged: () => void, onClose: () => void) {
  const paseo = usePaseo();
  const toast = useToast();
  const ready = useRpc(muxChatReadyRpc);
  const restartRpc = useRpc(muxAgentRestartRpc);
  const markPaneSeen = useMarkPaneSeen();
  const restartMutationKey = useMemo(() => ["mux", "restart", terminalId] as const, [terminalId]);
  const restart = useMutation({
    mutationKey: restartMutationKey,
    mutationFn: (target: { agent: FlatAgent["agent"]; label: string }) =>
      restartRpc({ terminalId: target.agent.terminalId, paneId: target.agent.paneId }),
    onSuccess: async (_result, target) => {
      markPaneSeen({ terminalId: target.agent.terminalId });
      toast.show("Restarted; input is enabled", { variant: "success" });
      onChanged();
      // The old chat stays read-only (it was frozen): open a fresh one on the same conversation and archive the old one.
      // Use the pre-restart `target` snapshot captured when Restart was clicked: an overview poll during the SIGTERM ->
      // relaunch window can transiently observe the pane at its plain shell (`paseoAgentId: null`, `provider: null`),
      // which would otherwise skip rebinding and leave the user on a frozen chat.
      if (target.agent.paseoAgentId && navigation) {
        try {
          const fresh = await bindMuxChat(paseo, ready, target.agent, target.label);
          await paseo.agents.ref(target.agent.paseoAgentId).archive().catch(() => undefined);
          navigation.openAgent({ agentId: fresh });
        } catch (error) {
          toast.error(`Restarted, but couldn't reopen the chat: ${errorMessage(error)}`);
        }
      }
      onClose();
    },
    // The toast is the only restart error surface: it still shows if the sheet was closed while restarting.
    onError: (error) => toast.error(errorMessage(error)),
  });
  const restartInFlight = useIsMutating({ mutationKey: restartMutationKey }) > 0;
  const restarting = restart.isPending || restartInFlight;
  return { restart, restarting };
}

export function useClosePane(agent: FlatAgent["agent"], onChanged: () => void, onClose: () => void) {
  const toast = useToast();
  const closeRpc = useRpc(muxPaneCloseRpc);
  const [unverifiedReason, setUnverifiedReason] = useState<string | null>(null);
  const clearUnverified = useCallback(() => setUnverifiedReason(null), []);
  const closeMutationKey = useMemo(() => ["mux", "close", agent.terminalId] as const, [agent.terminalId]);
  const closePane = useMutation({
    mutationKey: closeMutationKey,
    mutationFn: (input: ClosePaneInput) => {
      const archiveChat = typeof input === "boolean" ? input : input.archiveChat;
      const confirmUnverified = typeof input === "boolean" ? false : Boolean(input.confirmUnverified);
      return closeRpc({
        terminalId: agent.terminalId,
        paneId: agent.paneId,
        archiveChat,
        ...(agent.closeIdentity ? { expected: agent.closeIdentity } : {}),
        ...(confirmUnverified ? { confirmUnverified: true } : {}),
      });
    },
    onSuccess: (result) => {
      if (result.closed === false && result.status === "unverified") {
        setUnverifiedReason(result.reason?.trim() || "Couldn't verify the live process running in this pane.");
        return;
      }
      setUnverifiedReason(null);
      onChanged();
      onClose();
      const notice = paneCloseToast(result);
      toast.show(notice.message, { variant: notice.variant });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const closeInFlight = useIsMutating({ mutationKey: closeMutationKey }) > 0;
  const closing = closePane.isPending || closeInFlight;
  return { closePane, closing, unverifiedReason, clearUnverified };
}

function ClosePaneArchiveCheckbox({ checked, disabled, label, onToggle, styles }: {
  checked: boolean;
  disabled: boolean;
  label: string;
  onToggle(): void;
  styles: Styles;
}) {
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked, disabled }}
      aria-checked={checked}
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onToggle}
      onFocus={recordFocusEvent}
      onBlur={recordBlurEvent}
      hitSlop={{ top: 6, bottom: 6, left: 0, right: 0 }}
      style={({ pressed, hovered, focused }: WebPressableState) => [
        styles.checkboxRow,
        hovered && !disabled && styles.surfaceHovered,
        focused && !disabled && !isFocusOutlineSuppressed() && styles.focused,
        pressed && !disabled && styles.pressed,
        disabled && styles.disabled,
      ]}
    >
      <View style={[styles.checkboxBox, checked && styles.checkboxBoxChecked]}>
        {checked ? (
          <View accessibilityElementsHidden importantForAccessibility="no">
            <Icon name="Check" size={12} color={styles.checkboxMark?.color} />
          </View>
        ) : null}
      </View>
      <Text style={styles.text}>{label}</Text>
    </Pressable>
  );
}

export function PaneSheetDangerZone({
  agent, label, remoteMachine, hasRemoteChat, hasLinkedChats, archiveLinkedLabel, hasPiCompanion,
  degraded, readOnly, canRestart, canClosePane, busy, stale, staleReason,
  restart, restarting, closePane, closing, unverifiedReason, clearUnverified, theme, styles,
}: {
  agent: FlatAgent["agent"];
  label: string;
  remoteMachine: string | null;
  hasRemoteChat: boolean;
  hasLinkedChats: boolean;
  archiveLinkedLabel: string;
  hasPiCompanion: boolean;
  degraded: boolean;
  readOnly: boolean;
  canRestart: boolean;
  canClosePane: boolean;
  busy: boolean;
  stale: boolean;
  staleReason: string | null;
  restart: ReturnType<typeof useRestartAgent>["restart"];
  restarting: boolean;
  closePane: ReturnType<typeof useClosePane>["closePane"];
  closing: boolean;
  unverifiedReason: string | null;
  clearUnverified(): void;
  theme: Theme;
  styles: Styles;
}) {
  const [confirmRestart, setConfirmRestart] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [archiveChat, setArchiveChat] = useState(true);

  const awaitingUnverifiedConfirm = unverifiedReason !== null;
  const effectiveStaleReason = stale ? (staleReason || DEFAULT_STALE_ACTION_REASON) : null;
  const confirmingClose = canClosePane && confirmClose;
  const showRestartTrigger = canRestart && !confirmRestart;
  const showCloseTrigger = canClosePane && !confirmingClose;
  const hasDangerActions = showRestartTrigger || showCloseTrigger;
  const hasDangerZone = hasDangerActions || confirmRestart || confirmingClose;

  const palette = paletteFor(theme);
  const dangerZoneStyle = useMemo(
    () => ({
      borderTopWidth: 1,
      borderTopColor: palette.dangerTint,
      paddingTop: SPACE.md,
      marginTop: SPACE.xs,
      gap: SPACE.sm,
    }),
    [palette.dangerTint],
  );
  const dangerLabelStyle = useMemo(
    () => [styles.label, { color: palette.statusDanger }],
    [styles.label, palette.statusDanger],
  );
  const dangerButtonStyles = useMemo<Styles>(
    () => ({
      ...styles,
      secondary: {
        ...styles.secondary,
        backgroundColor: palette.dangerTint,
        borderColor: palette.dangerTint,
      },
      outline: {
        ...styles.outline,
        backgroundColor: "transparent",
        borderColor: palette.statusDanger,
      },
      secondaryText: {
        ...styles.secondaryText,
        color: palette.statusDanger,
      },
    }),
    [styles, palette.dangerTint, palette.statusDanger],
  );

  if (!hasDangerZone) return null;

  const closeConfirmTitle = remoteMachine ? `Close ${label} on ${remoteMachine}?` : `Close ${label}?`;
  const closeConfirmWarning = closePaneWarningText(agent, remoteMachine, hasRemoteChat);

  return (
    <View style={dangerZoneStyle}>
      <Text style={dangerLabelStyle} accessibilityRole="header">DANGER ZONE</Text>
      {effectiveStaleReason ? (
        <Text style={styles.muted} selectable>{effectiveStaleReason}</Text>
      ) : null}
      {hasDangerActions ? (
        <View style={styles.actions}>
          {showRestartTrigger ? (
            <Button
              label={restarting ? "Restarting…" : !hasPiCompanion && readOnly ? "Restart to enable input" : !hasPiCompanion && degraded ? "Restart to enable companion" : "Restart agent"}
              disabled={busy || stale}
              onPress={() => {
                if (restarting || stale) return;
                setConfirmClose(false);
                setConfirmRestart(true);
              }}
              styles={dangerButtonStyles}
            />
          ) : null}
          {showCloseTrigger ? (
            <Button
              kind="outline"
              label={closing ? "Closing…" : "Close pane"}
              disabled={busy || stale}
              onPress={() => {
                if (busy || stale) return;
                clearUnverified();
                setConfirmRestart(false);
                setArchiveChat(true);
                setConfirmClose(true);
              }}
              styles={dangerButtonStyles}
            />
          ) : null}
        </View>
      ) : null}

      {confirmRestart ? (
        <Banner tone="danger" title={`Restart ${label}?`} styles={styles} theme={theme}
          action={(
            <>
              <Button
                kind="destructive"
                label={restarting ? "Restarting…" : "Restart"}
                disabled={restarting || stale}
                onPress={() => {
                  if (restarting || stale) return;
                  restart.mutate({ agent, label });
                }}
                styles={styles}
              />
              <Button kind="outline" label="Cancel" disabled={restarting} onPress={() => setConfirmRestart(false)} styles={styles} />
            </>
          )}
        >
          {`${agent.harness ?? "The agent"} quits and resumes this same conversation in the same pane. Anything typed in its terminal but not sent is lost.`}
        </Banner>
      ) : null}

      {confirmingClose ? (
        <Banner
          tone="danger"
          title={closeConfirmTitle}
          styles={styles}
          theme={theme}
          action={(
            <>
              <Button
                kind="destructive"
                label={closing ? "Closing…" : awaitingUnverifiedConfirm ? "Close anyway" : "Close"}
                disabled={busy || stale}
                onPress={() => {
                  if (busy || stale) return;
                  const shouldArchive = hasLinkedChats && archiveChat;
                  if (awaitingUnverifiedConfirm) {
                    closePane.mutate({ archiveChat: shouldArchive, confirmUnverified: true });
                  } else {
                    closePane.mutate(shouldArchive);
                  }
                }}
                styles={styles}
              />
              <Button
                kind="outline"
                label="Cancel"
                disabled={closing}
                onPress={() => {
                  clearUnverified();
                  setConfirmClose(false);
                }}
                styles={styles}
              />
            </>
          )}
        >
          <Text style={styles.muted} selectable>
            {closeConfirmWarning}
          </Text>
          {awaitingUnverifiedConfirm ? (
            <Text style={styles.muted} selectable>
              {`${unverifiedReason} ${CLOSE_PANE_UNVERIFIED_FOLLOWUP}`}
            </Text>
          ) : null}
          {hasLinkedChats ? (
            <ClosePaneArchiveCheckbox
              checked={archiveChat}
              disabled={closing || stale}
              label={archiveLinkedLabel}
              onToggle={() => setArchiveChat((prev) => !prev)}
              styles={styles}
            />
          ) : null}
        </Banner>
      ) : null}
    </View>
  );
}
