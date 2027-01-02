import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useIsMutating, useMutation } from "@tanstack/react-query";
import { muxAgentRestartRpc, muxChatReadyRpc, muxPaneCloseRpc } from "../../shared/rpc.js";
import { bindMuxChat } from "../actions.js";
import { paneCloseCopy } from "../helpers-close-copy.js";
import { tapClock, tappedTooSoon } from "../helpers-pane-actions.js";
import { errorMessage, paneCloseToast } from "../helpers.js";
import type { FlatAgent } from "../view.js";
import { isFocusOutlineSuppressed, recordBlurEvent, recordFocusEvent } from "./focus-visible.js";
import { useMarkPaneSeen } from "./hooks.js";
import { Button } from "./primitives.js";
import { paletteFor, SPACE, type Navigation, type Styles, type Theme, type WebPressableState } from "./styles.js";

const DEFAULT_STALE_ACTION_REASON =
  "Overview is reconnecting — wait for fresh data before restarting or closing this pane.";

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
  // `at` is when `Close anyway` took the place of `Close pane` (see `tappedTooSoon`).
  const [unverified, setUnverified] = useState<{ reason: string; at: number } | null>(null);
  const clearUnverified = useCallback(() => setUnverified(null), []);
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
        setUnverified({ reason: result.reason?.trim() || "Couldn't verify the live process running in this pane.", at: tapClock() });
        return;
      }
      setUnverified(null);
      onChanged();
      onClose();
      const notice = paneCloseToast(result);
      toast.show(notice.message, { variant: notice.variant });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const closeInFlight = useIsMutating({ mutationKey: closeMutationKey }) > 0;
  const closing = closePane.isPending || closeInFlight;
  return { closePane, closing, unverifiedReason: unverified?.reason ?? null, unverifiedAt: unverified?.at ?? 0, clearUnverified };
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

/** An in-place confirmation that takes over the actions row: text over the full width, the buttons under it. */
function ConfirmCard({ title, confirm, cancel, compact, styles, children }: {
  title: string;
  confirm: ReactNode;
  cancel: ReactNode;
  compact: boolean;
  styles: Styles;
  children: ReactNode;
}) {
  return (
    <View accessibilityRole="alert" style={[styles.card, { padding: SPACE.lg, gap: SPACE.md }]}>
      <View style={styles.stackTight}>
        <Text style={styles.h2}>{title}</Text>
        {children}
      </View>
      {/* Stacked on a phone with Cancel at the bottom; on a wide screen the confirming button is rightmost. */}
      <View style={[styles.actions, !compact && { justifyContent: "flex-end" }]}>
        {compact ? <>{confirm}{cancel}</> : <>{cancel}{confirm}</>}
      </View>
    </View>
  );
}

export function PaneSheetDangerZone({
  agent, label, tab, tabPanes, compact, remoteMachine, hasRemoteChat, hasLinkedChats, archiveLinkedLabel, hasPiCompanion,
  degraded, readOnly, canRestart, canClosePane, busy, stale, staleReason,
  restart, restarting, closePane, closing, unverifiedReason, unverifiedAt, clearUnverified, theme, styles,
}: {
  agent: FlatAgent["agent"];
  label: string;
  tab: FlatAgent["tab"];
  tabPanes: number;
  compact: boolean;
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
  unverifiedAt: number;
  clearUnverified(): void;
  theme: Theme;
  styles: Styles;
}) {
  const [confirmRestart, setConfirmRestart] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [archiveChat, setArchiveChat] = useState(true);
  const cardOpenedAt = useRef(0);

  const awaitingUnverifiedConfirm = unverifiedReason !== null;
  const effectiveStaleReason = stale ? (staleReason || DEFAULT_STALE_ACTION_REASON) : null;
  const confirmingClose = canClosePane && confirmClose;
  // A confirmation takes the place of the whole actions row.
  const showActions = !confirmRestart && !confirmingClose && (canRestart || canClosePane);

  const palette = paletteFor(theme);
  const closeTriggerStyles = useMemo<Styles>(
    () => ({ ...styles, secondaryText: { ...styles.secondaryText, color: palette.statusDanger } }),
    [styles, palette.statusDanger],
  );
  const bodyStyle = useMemo(() => [styles.muted, { lineHeight: 19 }], [styles.muted]);
  const warningStyle = useMemo(
    () => [...bodyStyle, { color: theme.colors.foreground, fontWeight: "500" as const }],
    [bodyStyle, theme.colors.foreground],
  );

  if (!showActions && !confirmRestart && !confirmingClose) return null;

  const closeCopy = paneCloseCopy({ agent, label, tab, tabPanes, remoteMachine, hasRemoteChat, unverifiedReason });

  return (
    <View style={styles.stack}>
      {effectiveStaleReason ? (
        <Text style={styles.muted} selectable>{effectiveStaleReason}</Text>
      ) : null}
      {showActions ? (
        <View style={styles.actions}>
          {canRestart ? (
            <Button
              label={restarting ? "Restarting…" : !hasPiCompanion && readOnly ? "Restart to enable input" : !hasPiCompanion && degraded ? "Restart to enable companion" : "Restart agent"}
              disabled={busy || stale}
              onPress={() => {
                if (restarting || stale) return;
                cardOpenedAt.current = tapClock();
                setConfirmClose(false);
                setConfirmRestart(true);
              }}
              styles={styles}
            />
          ) : null}
          {canClosePane ? (
            <Button
              kind="outline"
              label={closing ? "Closing…" : "Close pane"}
              disabled={busy || stale}
              onPress={() => {
                if (busy || stale) return;
                cardOpenedAt.current = tapClock();
                clearUnverified();
                setConfirmRestart(false);
                setArchiveChat(true);
                setConfirmClose(true);
              }}
              styles={closeTriggerStyles}
            />
          ) : null}
        </View>
      ) : null}

      {confirmRestart ? (
        <ConfirmCard
          title={`Restart ${label}?`}
          compact={compact}
          styles={styles}
          confirm={(
            <Button
              kind="destructive"
              label={restarting ? "Restarting…" : "Restart"}
              disabled={restarting || stale}
              onPress={() => {
                if (restarting || stale || tappedTooSoon(cardOpenedAt.current)) return;
                restart.mutate({ agent, label });
              }}
              styles={styles}
            />
          )}
          cancel={<Button kind="outline" label="Cancel" disabled={restarting} onPress={() => setConfirmRestart(false)} styles={styles} />}
        >
          <Text style={bodyStyle} selectable>
            {`${agent.harness ?? "The agent"} quits and resumes this same conversation in the same pane. Anything typed in its terminal but not sent is lost.`}
          </Text>
        </ConfirmCard>
      ) : null}

      {confirmingClose ? (
        <ConfirmCard
          title={closeCopy.title}
          compact={compact}
          styles={styles}
          confirm={(
            <Button
              kind="destructive"
              label={closing ? "Closing…" : awaitingUnverifiedConfirm ? "Close anyway" : "Close pane"}
              disabled={busy || stale}
              onPress={() => {
                if (busy || stale || tappedTooSoon(Math.max(cardOpenedAt.current, unverifiedAt))) return;
                const shouldArchive = hasLinkedChats && archiveChat;
                if (awaitingUnverifiedConfirm) {
                  closePane.mutate({ archiveChat: shouldArchive, confirmUnverified: true });
                } else {
                  closePane.mutate(shouldArchive);
                }
              }}
              styles={styles}
            />
          )}
          cancel={(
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
          )}
        >
          {closeCopy.warning ? <Text style={warningStyle} selectable>{closeCopy.warning}</Text> : null}
          {closeCopy.body.map((line) => (
            <Text key={line} style={bodyStyle} selectable>{line}</Text>
          ))}
          {hasLinkedChats ? (
            <ClosePaneArchiveCheckbox
              checked={archiveChat}
              disabled={closing || stale}
              label={archiveLinkedLabel}
              onToggle={() => setArchiveChat((prev) => !prev)}
              styles={styles}
            />
          ) : null}
        </ConfirmCard>
      ) : null}
    </View>
  );
}
