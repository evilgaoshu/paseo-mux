import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useIsMutating, useMutation } from "@tanstack/react-query";
import { muxAgentRestartRpc, muxChatReadyRpc, muxDuplicatesArchiveRpc, muxOverviewRpc, muxPaneCloseRpc } from "../../shared/rpc.js";
import { bindMuxChat } from "../actions.js";
import {
  agentLabel,
  archiveDuplicatesLabel,
  archiveFailureMessage,
  backendLabel,
  backendOf,
  compactHomePath,
  configuredRemoteHostAlias,
  duplicateArchiveSkippedMessage,
  duplicateChatsToArchive,
  errorMessage,
  freshDuplicatesToArchive,
  isFinishedUnseen,
  remoteHostOf,
  PASEO_MUX_INSTALL_COMMAND,
  isLocalPiAgent,
  paneCloseToast,
  plainState,
  rowActions,
  statusLabel,
  type CompanionNotice,
} from "../helpers.js";
import { detailLines } from "../row.js";
import type { FlatAgent } from "../view.js";
import { useCopyText, useInstallCompanion, useMarkPaneSeen, useOpenAgent, useOpenAgentInFlight, useOpenTerminal, type RemoteHostsState, type RemoteMachineStatus } from "./hooks.js";
import { Banner, Button, ErrorText, SheetSection } from "./primitives.js";
import { RemoteHostAliasPicker } from "./remote-host-alias-picker.js";
import { paletteFor, SPACE, type Navigation, type Styles, type Theme, type WebPressableState } from "./styles.js";

interface RemotePaneBannerSpec {
  readonly tone: "accent" | "warning";
  readonly title: string;
  readonly text: string;
  readonly showInstallCommand: boolean;
}

function muxProvidersIncludes(providers: ReadonlySet<string> | readonly string[], provider: string): boolean {
  for (const candidate of providers) {
    if (candidate === provider) return true;
  }
  return false;
}

/**
 * The "Runs on <machine>" banner for a remote pane. `canOpenTerminal` is `actions.openTerminal`: Rex panes (and any
 * pane without an attach command) can't be opened as a terminal, so the banner must not promise one.
 */
function remotePaneBanner(
  agent: { plain: boolean; provider: string | null; cwd: string | null },
  remoteMachine: string | null,
  canNavigate: boolean,
  hasOpenAgent: boolean,
  canOpenTerminal: boolean,
  remoteHosts: RemoteHostsState | null | undefined,
  remoteStatus: RemoteMachineStatus | undefined,
): RemotePaneBannerSpec | null {
  if (!remoteMachine) return null;
  const title = `Runs on ${remoteMachine}`;
  /** Ends a clause: "…here; you can already open its terminal." when the terminal is on offer, else "…here." */
  const andTerminal = (text: string, when: "already" | "still") =>
    canOpenTerminal ? `${text}; you can ${when} open its terminal.` : `${text}.`;
  /** Appends "You can still open its terminal." as its own sentence when the terminal is on offer. */
  const plusTerminal = (text: string, when: "already" | "still") =>
    canOpenTerminal ? `${text} You can ${when} open its terminal.` : text;
  const openHere = [canOpenTerminal ? "its terminal" : null, hasOpenAgent ? "its chat" : null].filter(Boolean).join(" and ");
  const defaultSetupText = `${openHere ? `Here you can open ${openHere}. ` : ""}Attaching a new chat or restarting the agent needs ${remoteMachine}'s own Paseo daemon: run this on ${remoteMachine}, then connect Paseo to it.`;
  switch (remoteStatus?.kind) {
    case "ready": {
      if (hasOpenAgent || agent.plain || !canNavigate || !agent.provider) {
        return null;
      }
      const { muxProviders } = remoteStatus.target;
      if (muxProviders !== undefined && !muxProvidersIncludes(muxProviders, agent.provider)) {
        return {
          tone: "accent",
          title,
          text: andTerminal(`Paseo host ${remoteStatus.hostLabel} does not register ${agent.provider} yet. Update paseo-mux on ${remoteMachine} to attach a chat here`, "already"),
          showInstallCommand: true,
        };
      }
      const reason = !agent.cwd
        ? "this pane has no working folder path"
        : "this pane's remote terminal ID could not be mapped to a local ID";
      return {
        tone: "accent",
        title,
        text: plusTerminal(`Can't attach a chat on Paseo host ${remoteStatus.hostLabel} because ${reason}.`, "still"),
        showInstallCommand: false,
      };
    }
    case "loading":
      return {
        tone: "accent",
        title,
        text: plusTerminal(`Checking Paseo host ${remoteStatus.hostLabel}…`, "already"),
        showInstallCommand: false,
      };
    case "offline": {
      const detail =
        remoteStatus.connectionStatus === "connecting"
          ? " (connecting)"
          : remoteStatus.connectionStatus === "error"
            ? " (unreachable)"
            : "";
      return {
        tone: "accent",
        title,
        text: andTerminal(`Paseo host ${remoteStatus.hostLabel} is offline${detail}. Bring it online in Paseo to open or attach chats here`, "still"),
        showInstallCommand: false,
      };
    }
    case "missing-plugin":
      return {
        tone: "accent",
        title,
        text: andTerminal(`Paseo host ${remoteStatus.hostLabel} is online, but paseo-mux is not installed on it yet. Run this on ${remoteMachine} to open or attach chats here`, "already"),
        showInstallCommand: true,
      };
    case "no-backend":
      // paseo-mux is installed there: the install command wouldn't help, a terminal backend on that host would.
      return {
        tone: "accent",
        title,
        text: andTerminal(`paseo-mux on Paseo host ${remoteStatus.hostLabel} has no terminal backend available${remoteStatus.reason ? ` (${remoteStatus.reason})` : ""}. Make tmux, herdr-core or Rex reachable there to open or attach chats here`, "already"),
        showInstallCommand: false,
      };
    case "ambiguous":
      return {
        tone: "warning",
        title,
        text: andTerminal(`Multiple Paseo hosts match ${remoteMachine}, so Mux won't guess which host to use. Give the host a unique name in Paseo or switch to it directly`, "still"),
        showInstallCommand: false,
      };
    case "query-error":
      return {
        tone: "warning",
        title,
        text: plusTerminal(`Couldn't load chats from Paseo host ${remoteStatus.hostLabel} (${remoteStatus.error}).`, "still"),
        showInstallCommand: false,
      };
    case "unmatched":
    case undefined:
      if (remoteHosts?.supported) {
        const configuredAlias = configuredRemoteHostAlias(remoteMachine, remoteHosts.aliases);
        if (configuredAlias && remoteHosts.currentServerId && configuredAlias === remoteHosts.currentServerId) {
          return {
            tone: "warning",
            title,
            text: andTerminal(`Saved alias for ${remoteMachine} points to this host (${configuredAlias}), which isn't allowed. Map ${remoteMachine} to another Paseo host or remove the alias`, "already"),
            showInstallCommand: false,
          };
        }
        if (configuredAlias) {
          return {
            tone: "warning",
            title,
            text: andTerminal(`${remoteMachine} is aliased to Paseo host ${configuredAlias}, which is not configured here. Pick another Paseo host or remove the alias to open or attach chats here`, "already"),
            showInstallCommand: false,
          };
        }
        // Hosts match on explicit alias or exact label (or server ID): a host added as e.g. `user@10.0.0.5` never
        // matches `homelab` without an alias or matching label, so point at label/alias before setup.
        return {
          tone: "accent",
          title,
          text: andTerminal(`No online Paseo host named ${remoteMachine} matched. If ${remoteMachine} is already connected to Paseo, set that host's label to exactly "${remoteMachine}". Otherwise run this on ${remoteMachine} and connect Paseo to it to open or attach chats here`, "already"),
          showInstallCommand: true,
        };
      }
      return { tone: "accent", title, text: defaultSetupText, showInstallCommand: true };
  }
}

const CLOSE_PANE_WARNING =
  "This terminates the terminal process running in this pane and closes the tab if it is the last pane in the tab.";
const CLOSE_PANE_UNVERIFIED_FOLLOWUP =
  "Confirm again only if you are sure you still want to terminate this pane.";
const DEFAULT_STALE_ACTION_REASON =
  "Overview is reconnecting — wait for fresh data before restarting or closing this pane.";

type ClosePaneInput = boolean | { archiveChat: boolean; confirmUnverified?: boolean };

function useClosePane(agent: FlatAgent["agent"], onChanged: () => void, onClose: () => void) {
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
      hitSlop={{ top: 6, bottom: 6, left: 0, right: 0 }}
      style={({ pressed, hovered, focused }: WebPressableState) => [
        styles.checkboxRow,
        hovered && !disabled && styles.surfaceHovered,
        focused && !disabled && styles.focused,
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

/**
 * Lightweight close confirmation opened from a row's inline `×` button: shows only the close confirmation
 * (warning, optional linked-chat archive toggle, and Close / Cancel buttons) without the full pane sheet.
 */
export function ClosePaneSheet({ item, onClose, stale = false, staleReason, styles, onChanged }: {
  item: FlatAgent | null;
  onClose(): void;
  stale?: boolean;
  staleReason?: string | null;
  styles: Styles;
  onChanged(): void;
}) {
  const onOpenChange = useCallback((next: boolean) => { if (!next) onClose(); }, [onClose]);
  const canClose = item !== null && !remoteHostOf(item.agent.terminalId);
  return (
    <Modal title={canClose ? `Close ${agentLabel(item.agent)}?` : ""} open={canClose} onOpenChange={onOpenChange}>
      <Modal.Content>
        {canClose ? (
          <ClosePaneSheetBody
            key={item.agent.terminalId}
            item={item}
            stale={stale}
            staleReason={staleReason ?? null}
            styles={styles}
            onChanged={onChanged}
            onClose={onClose}
          />
        ) : null}
      </Modal.Content>
    </Modal>
  );
}

function ClosePaneSheetBody({ item, stale, staleReason, styles, onChanged, onClose }: {
  item: FlatAgent; stale: boolean; staleReason: string | null; styles: Styles; onChanged(): void; onClose(): void;
}) {
  const { agent } = item;
  const [archiveChat, setArchiveChat] = useState(true);
  const { closePane, closing, unverifiedReason, clearUnverified } = useClosePane(agent, onChanged, onClose);
  const duplicates = duplicateChatsToArchive(agent);
  const hasLinkedChats = Boolean(agent.paseoAgentId) || duplicates.length > 0;
  const linkedChatCount = (agent.paseoAgentId ? 1 : 0) + duplicates.length;
  const archiveLinkedLabel = linkedChatCount > 1 ? "Also archive linked Paseo chats" : "Also archive linked Paseo chat";
  const effectiveStaleReason = stale ? (staleReason || DEFAULT_STALE_ACTION_REASON) : null;
  const awaitingUnverifiedConfirm = unverifiedReason !== null;

  return (
    <>
      <Text style={styles.muted} selectable>{CLOSE_PANE_WARNING}</Text>
      {awaitingUnverifiedConfirm ? (
        <Text style={styles.muted} selectable>{`${unverifiedReason} ${CLOSE_PANE_UNVERIFIED_FOLLOWUP}`}</Text>
      ) : null}
      {effectiveStaleReason ? (
        <Text style={styles.muted} selectable>{effectiveStaleReason}</Text>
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
      <View style={styles.actions}>
        <Button
          kind="destructive"
          label={closing ? "Closing…" : awaitingUnverifiedConfirm ? "Close anyway" : "Close"}
          disabled={closing || stale}
          onPress={() => {
            if (closing || stale) return;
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
            onClose();
          }}
          styles={styles}
        />
      </View>
    </>
  );
}

/**
 * Everything about one pane that the row doesn't show: its facts, the attach command, and the less common actions
 * (open in terminal, restart, close pane, archive duplicate chats). Destructive steps ask first, in place.
 */
export function PaneSheet({ item, onClose, skewMs, companion, remoteHosts, stale = false, staleReason, theme, styles, navigation, onChanged }: {
  item: FlatAgent | null;
  onClose(): void;
  skewMs: number;
  companion?: CompanionNotice | null;
  remoteHosts?: RemoteHostsState | null;
  stale?: boolean;
  staleReason?: string | null;
  theme: Theme;
  styles: Styles;
  navigation: Navigation;
  onChanged(): void;
}) {
  const onOpenChange = useCallback((next: boolean) => { if (!next) onClose(); }, [onClose]);
  return (
    <Modal title={item ? agentLabel(item.agent) : ""} open={item !== null} onOpenChange={onOpenChange}>
      <Modal.Content>
        {item ? (
          <PaneSheetBody
            key={item.agent.terminalId}
            item={item}
            skewMs={skewMs}
            companion={companion ?? null}
            remoteHosts={remoteHosts ?? null}
            stale={stale}
            staleReason={staleReason ?? null}
            theme={theme}
            styles={styles}
            navigation={navigation}
            onChanged={onChanged}
            onClose={onClose}
          />
        ) : null}
      </Modal.Content>
    </Modal>
  );
}

function PaneSheetBody({ item, skewMs, companion, remoteHosts, stale, staleReason, theme, styles, navigation, onChanged, onClose }: {
  item: FlatAgent; skewMs: number; companion: CompanionNotice | null; remoteHosts: RemoteHostsState | null; stale: boolean; staleReason: string | null; theme: Theme; styles: Styles; navigation: Navigation; onChanged(): void; onClose(): void;
}) {
  const { agent } = item;
  const paseo = usePaseo();
  const toast = useToast();
  const label = agentLabel(agent);
  const remoteMachine = remoteHostOf(agent.terminalId);
  const remoteStatus = remoteMachine ? remoteHosts?.byMachine.get(remoteMachine) : undefined;
  const actions = rowActions(agent, {
    canNavigate: Boolean(navigation),
    remoteTarget: remoteStatus?.kind === "ready" ? remoteStatus.target : null,
    currentServerId: remoteHosts?.currentServerId,
  });
  const degraded = agent.inputMode === "degraded";
  const readOnly = !degraded && (agent.inputMode === "readonly" || agent.inputReady === false);
  const idle = agent.status === "idle" || agent.status === "done";
  const { link, open } = useOpenAgent(navigation, onChanged, remoteHosts);
  // Also true when the attach started from the row, or from this sheet before it was closed and reopened.
  const openInFlight = useOpenAgentInFlight(agent.terminalId);
  const opening = link.isPending || openInFlight;
  const terminal = useOpenTerminal(navigation);
  const details = useMemo(() => detailLines(item, Date.now() + skewMs), [item, skewMs]);
  const [confirmRestart, setConfirmRestart] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [archiveChat, setArchiveChat] = useState(true);
  const [confirmReplaceCompanion, setConfirmReplaceCompanion] = useState(false);

  const ready = useRpc(muxChatReadyRpc);
  const restartRpc = useRpc(muxAgentRestartRpc);
  const markPaneSeen = useMarkPaneSeen();
  const restartMutationKey = useMemo(() => ["mux", "restart", agent.terminalId] as const, [agent.terminalId]);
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

  const { closePane, closing, unverifiedReason, clearUnverified } = useClosePane(agent, onChanged, onClose);
  const awaitingUnverifiedConfirm = unverifiedReason !== null;

  const duplicates = duplicateChatsToArchive(agent);
  const hasLinkedChats = Boolean(agent.paseoAgentId) || duplicates.length > 0;
  const linkedChatCount = (agent.paseoAgentId ? 1 : 0) + duplicates.length;
  const archiveLinkedLabel = linkedChatCount > 1 ? "Also archive linked Paseo chats" : "Also archive linked Paseo chat";
  const fetchOverview = useRpc(muxOverviewRpc);
  const archiveOnServer = useRpc(muxDuplicatesArchiveRpc);
  const archive = useMutation({
    // The sheet is up to one refetch old: archive only what a fresh overview (which never starts the backend) still lists
    // as duplicates of the same owner; the server re-checks the owner again just before archiving.
    mutationFn: async () => {
      const plan = freshDuplicatesToArchive(agent, await fetchOverview({ noAutoStart: true }));
      if (plan.skip) return { plan, failure: null };
      if (!agent.paseoAgentId) return { plan: { skip: "owner-changed" as const, archive: [] as [] }, failure: null };
      const result = await archiveOnServer({ terminalId: agent.terminalId, paneId: agent.paneId, ownerId: agent.paseoAgentId, ids: plan.archive });
      if (result.skip) return { plan: { skip: result.skip, archive: [] as [] }, failure: null };
      return { plan: null, failure: archiveFailureMessage(result.archived.length + result.failures.length, result.failures) };
    },
    onSuccess: ({ plan, failure }) => {
      onChanged();
      if (plan) toast.show(duplicateArchiveSkippedMessage(plan), { variant: "info" });
      else if (failure) toast.error(failure);
      else toast.show("Archived", { variant: "success" });
    },
    onError: (error) => toast.error(`Couldn't check the chats before archiving: ${errorMessage(error)}`),
  });

  const copyText = useCopyText();
  const installCompanion = useInstallCompanion();

  const remoteBanner = remotePaneBanner(agent, remoteMachine, Boolean(navigation), Boolean(actions.openAgent), actions.openTerminal, remoteHosts, remoteStatus);
  const configuredAlias = remoteMachine ? configuredRemoteHostAlias(remoteMachine, remoteHosts?.aliases) : null;
  const availableAliasHosts = remoteHosts?.availableHosts ?? [];
  const canMapHost = Boolean(
    remoteMachine &&
    remoteHosts?.canEditAliases &&
    remoteHosts.setAlias &&
    availableAliasHosts.length > 0 &&
    (remoteStatus?.kind === "unmatched" || remoteStatus?.kind === "ambiguous"),
  );
  const canRemoveAlias = Boolean(
    remoteMachine &&
    remoteHosts?.canEditAliases &&
    remoteHosts.removeAlias &&
    configuredAlias &&
    remoteStatus?.kind === "unmatched",
  );
  const [mappingHost, setMappingHost] = useState(false);
  useEffect(() => {
    if (!canMapHost) setMappingHost(false);
  }, [canMapHost]);
  const handleSaveAlias = useCallback(
    async (serverId: string): Promise<boolean> => {
      if (!remoteMachine || !remoteHosts?.setAlias) return false;
      const ok = await remoteHosts.setAlias(remoteMachine, serverId);
      if (ok) {
        const target = availableAliasHosts.find((host) => host.serverId === serverId);
        const targetLabel = target?.label.trim() || serverId;
        toast.show(`Mapped ${remoteMachine} to ${targetLabel}`, { variant: "success" });
        setMappingHost(false);
      }
      return ok;
    },
    [remoteMachine, remoteHosts, availableAliasHosts, toast],
  );
  const handleRemoveAlias = useCallback(async (): Promise<boolean> => {
    if (!remoteMachine || !remoteHosts?.removeAlias) return false;
    const ok = await remoteHosts.removeAlias(remoteMachine);
    if (ok) {
      toast.show(`Removed alias for ${remoteMachine}`, { variant: "info" });
      setMappingHost(false);
    }
    return ok;
  }, [remoteMachine, remoteHosts, toast]);
  const localPi = isLocalPiAgent(agent);
  const piCompanion = localPi ? companion : null;
  const companionTarget = useMemo(() => ({ terminalId: agent.terminalId, paneId: agent.paneId }), [agent.terminalId, agent.paneId]);
  const replacingCompanion = piCompanion?.action === "replace";
  const updatingCompanion = piCompanion?.state === "outdated";
  const confirmingReplaceCompanion = replacingCompanion && confirmReplaceCompanion;
  useEffect(() => {
    if (!replacingCompanion) setConfirmReplaceCompanion(false);
  }, [replacingCompanion]);
  const busy = opening || terminal.isPending || restarting || closing || archive.isPending || installCompanion.isPending;
  const effectiveStaleReason = stale ? (staleReason || DEFAULT_STALE_ACTION_REASON) : null;
  const confirmingClose = actions.closePane && confirmClose;
  const summary = [
    agent.plain ? plainState(agent) : isFinishedUnseen(agent) ? "Finished" : statusLabel(agent.status),
    agent.harness,
    backendLabel(backendOf(agent)),
    remoteMachine ? `on ${remoteMachine}` : null,
    agent.model,
  ].filter(Boolean).join(" · ");
  const openChatLabel = opening ? "Opening…" : actions.openAgent === "bind" ? "Attach a chat" : "Open chat";
  const canRestart = actions.restart && ((!readOnly && !degraded) || idle);
  const hasPrimaryActions = Boolean(actions.openAgent || actions.openTerminal || duplicates.length > 0);
  const showRestartTrigger = canRestart && !confirmRestart;
  const showCloseTrigger = actions.closePane && !confirmingClose;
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
  const companionPath = compactHomePath(piCompanion?.path);
  const companionTitle = !piCompanion
    ? null
    : replacingCompanion
      ? "Companion path occupied"
      : updatingCompanion
        ? "Pi companion outdated"
        : piCompanion.state === "unknown"
          ? "Couldn't check Pi companion"
          : degraded
            ? "Fallback input"
            : readOnly
              ? "Read-only"
              : "Pi companion not installed";
  const companionText = !piCompanion
    ? null
    : replacingCompanion
      ? `Another file exists${companionPath ? ` at ${companionPath}` : ""}. Inspect before replacing.`
      : updatingCompanion
        ? `Update Pi companion${companionPath ? ` (${companionPath})` : ""} & reload`
        : piCompanion.state === "unknown"
          ? "See Settings → Plugins → Mux for help."
          : `Install Pi companion${companionPath ? ` (${companionPath})` : ""} for draft guard & model switch`;
  const companionButtonLabel = replacingCompanion
    ? (installCompanion.isPending ? "Replacing…" : "Replace")
    : updatingCompanion
      ? (installCompanion.isPending ? "Updating…" : "Update")
      : (installCompanion.isPending ? "Installing…" : "Install");

  return (
    <>
      <Text style={styles.muted}>{summary}</Text>

      {remoteBanner ? (
        <Banner tone={remoteBanner.tone} title={remoteBanner.title} styles={styles} theme={theme}>
          <Text style={styles.muted}>{remoteBanner.text}</Text>
          {canMapHost && mappingHost && remoteMachine ? (
            <RemoteHostAliasPicker
              machine={remoteMachine}
              availableHosts={availableAliasHosts}
              currentAliasServerId={configuredAlias}
              saving={Boolean(remoteHosts?.savingAliases)}
              saveError={remoteHosts?.aliasSaveError ?? null}
              onSave={handleSaveAlias}
              onRemove={canRemoveAlias ? handleRemoveAlias : undefined}
              onCancel={() => setMappingHost(false)}
              theme={theme}
              styles={styles}
            />
          ) : canMapHost || canRemoveAlias ? (
            <>
              <View style={styles.actions}>
                {canMapHost ? (
                  <Button
                    kind="secondary"
                    label={configuredAlias ? "Change Paseo host" : "Map to Paseo host"}
                    disabled={Boolean(remoteHosts?.savingAliases)}
                    onPress={() => setMappingHost(true)}
                    styles={styles}
                  />
                ) : null}
                {canRemoveAlias ? (
                  <Button
                    kind="outline"
                    label="Remove alias"
                    disabled={Boolean(remoteHosts?.savingAliases)}
                    onPress={() => void handleRemoveAlias()}
                    styles={styles}
                  />
                ) : null}
              </View>
              <ErrorText error={remoteHosts?.aliasSaveError} styles={styles} />
            </>
          ) : null}
          {remoteBanner.showInstallCommand && !mappingHost ? (
            <View style={styles.codeBox}>
              <Text style={[styles.mono, styles.grow]} selectable numberOfLines={2}>{PASEO_MUX_INSTALL_COMMAND}</Text>
              <Button label="Copy" accessibilityLabel="Copy setup command" onPress={() => copyText(PASEO_MUX_INSTALL_COMMAND)} styles={styles} />
            </View>
          ) : null}
        </Banner>
      ) : null}

      {hasPrimaryActions ? (
        <View style={styles.actions}>
          {actions.openAgent ? <Button kind="primary" label={openChatLabel} disabled={busy} onPress={() => open(agent, label)} styles={styles} /> : null}
          {actions.openTerminal ? (
            <Button kind={actions.openAgent ? "secondary" : "primary"} label={terminal.isPending ? "Opening…" : "Open in terminal"} disabled={busy} onPress={() => terminal.mutate({ agent, label, workspaceId: item.workspace.id }, { onSuccess: onClose })} styles={styles} />
          ) : null}
          {duplicates.length > 0 ? (
            <Button label={archive.isPending ? "Archiving…" : archiveDuplicatesLabel(duplicates.length)} disabled={busy} onPress={() => archive.mutate()} styles={styles} />
          ) : null}
        </View>
      ) : null}

      {piCompanion ? (
        <View style={styles.noticeRow}>
          <View style={styles.noticeRowBody}>
            <Text style={styles.noticeRowTitle}>{companionTitle}</Text>
            <Text style={styles.noticeRowText} selectable>{companionText}</Text>
          </View>
          {piCompanion.action && !confirmingReplaceCompanion ? (
            <Button
              kind={replacingCompanion ? "destructive" : "secondary"}
              label={companionButtonLabel}
              accessibilityLabel={piCompanion.actionLabel ?? companionButtonLabel}
              disabled={busy}
              onPress={
                replacingCompanion
                  ? () => setConfirmReplaceCompanion(true)
                  : () => installCompanion.mutate({ action: piCompanion.action!, target: companionTarget })
              }
              styles={styles}
            />
          ) : null}
        </View>
      ) : degraded ? (
        <View style={styles.noticeRow}>
          <View style={styles.noticeRowBody}>
            <Text style={styles.noticeRowTitle}>Fallback input</Text>
            <Text style={styles.noticeRowText} selectable>
              {localPi
                ? (idle
                  ? "Companion not active for this process — reload to enable exact draft/dialog guards & model switch"
                  : "Companion not active yet — run /reload in Pi or wait until idle")
                : "Remote Pi uses backend input (best-effort screen draft check only; no dialog guard or live model switching)"}
            </Text>
          </View>
          {localPi && idle ? (
            <Button
              kind="secondary"
              label={installCompanion.isPending ? "Reloading…" : "Reload"}
              accessibilityLabel="Reload Pi to enable companion"
              disabled={busy}
              onPress={() => installCompanion.mutate({ action: "reload", target: companionTarget })}
              styles={styles}
            />
          ) : null}
        </View>
      ) : readOnly ? (
        <View style={styles.noticeRow}>
          <View style={styles.noticeRowBody}>
            <Text style={styles.noticeRowTitle}>Read-only</Text>
            <Text style={styles.noticeRowText} selectable>
              {actions.restart
                ? (idle ? "Paseo can't verify live input for this agent. Restart to enable input." : "Paseo can't verify live input. Restart becomes available once idle.")
                : "Paseo can't verify live input for this agent."}
            </Text>
          </View>
        </View>
      ) : null}

      {confirmingReplaceCompanion ? (
        <Banner
          tone="danger"
          title="Replace existing file?"
          styles={styles}
          theme={theme}
          action={(
            <>
              <Button
                kind="destructive"
                label={installCompanion.isPending ? "Replacing…" : "Replace"}
                disabled={busy}
                onPress={() => {
                  if (busy) return;
                  installCompanion.mutate({ action: "replace", target: companionTarget }, { onSuccess: () => setConfirmReplaceCompanion(false) });
                }}
                styles={styles}
              />
              <Button
                kind="outline"
                label="Cancel"
                disabled={installCompanion.isPending}
                onPress={() => setConfirmReplaceCompanion(false)}
                styles={styles}
              />
            </>
          )}
        >
          {"This overwrites the existing file in Pi's extensions folder with this plugin's input companion. Any custom contents in that file will be lost."}
        </Banner>
      ) : null}
      {!agent.plain && !agent.provider ? <Text style={styles.muted}>No Mux provider handles this agent kind; you can still open its terminal.</Text> : null}
      {duplicates.length > 0 ? <Text style={styles.muted}>More than one chat is attached to this agent. The newest one opens from the list.</Text> : null}

      <ErrorText error={terminal.error ? errorMessage(terminal.error) : null} styles={styles} />

      {agent.attachCommand ? (
        <SheetSection label="Attach from any terminal" styles={styles}>
          <View style={styles.codeBox}>
            <Text style={[styles.mono, styles.grow]} selectable numberOfLines={2}>{agent.attachCommand}</Text>
            <Button label="Copy" accessibilityLabel="Copy attach command" onPress={() => copyText(agent.attachCommand)} styles={styles} />
          </View>
        </SheetSection>
      ) : null}

      <SheetSection label="Details" styles={styles}>
        {details.map((line) => (
          <View key={line.label} style={styles.detail}>
            <Text style={styles.detailLabel}>{line.label}</Text>
            <Text style={styles.detailValue} selectable>{line.value}</Text>
          </View>
        ))}
      </SheetSection>

      {hasDangerZone ? (
        <View style={dangerZoneStyle}>
          <Text style={dangerLabelStyle} accessibilityRole="header">DANGER ZONE</Text>
          {effectiveStaleReason ? (
            <Text style={styles.muted} selectable>{effectiveStaleReason}</Text>
          ) : null}
          {hasDangerActions ? (
            <View style={styles.actions}>
              {showRestartTrigger ? (
                <Button
                  label={restarting ? "Restarting…" : !piCompanion && readOnly ? "Restart to enable input" : !piCompanion && degraded ? "Restart to enable companion" : "Restart agent"}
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
              title={`Close ${label}?`}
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
                {CLOSE_PANE_WARNING}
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
      ) : null}
    </>
  );
}
