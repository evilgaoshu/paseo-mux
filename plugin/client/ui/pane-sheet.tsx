import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useIsMutating, useMutation } from "@tanstack/react-query";
import { isExperimentalHarness, withExperimentalLabel } from "../../shared/experimental.js";
import { muxAgentRestartRpc, muxChatReadyRpc, muxDuplicatesArchiveRpc, muxOverviewRpc, muxPaneCloseRpc } from "../../shared/rpc.js";
import { bindMuxChat } from "../actions.js";
import {
  agentLabel, archiveDuplicatesLabel, archiveFailureMessage, backendLabel, backendOf, compactHomePath,
  configuredRemoteHostAlias, duplicateArchiveSkippedMessage, duplicateChatsToArchive, errorMessage,
  freshDuplicatesToArchive, isFinishedUnseen, remoteHostOf, PASEO_MUX_INSTALL_COMMAND, isLocalPiAgent,
  paneCloseToast, plainState, rowActions, statusLabel, statusTone, type CompanionNotice,
} from "../helpers.js";
import { detailLines, type DetailLine } from "../row.js";
import type { FlatAgent } from "../view.js";
import { isFocusOutlineSuppressed, recordBlurEvent, recordFocusEvent } from "./focus-visible.js";
import { useCopyText, useInstallCompanion, useMarkPaneSeen, useOpenAgent, useOpenAgentInFlight, useOpenTerminal, type RemoteHostsState, type RemoteMachineStatus } from "./hooks.js";
import { BackendIcon, Badge, Banner, Button, ErrorText, HarnessBadge, HostBadge, SheetSection } from "./primitives.js";
import { RemoteHostAliasPicker } from "./remote-host-alias-picker.js";
import { paletteFor, SPACE, toneColor, type Navigation, type Styles, type Theme, type WebPressableState } from "./styles.js";

interface RemotePaneBannerSpec {
  readonly tone: "accent" | "warning";
  readonly title: string;
  readonly text: string;
  readonly showInstallCommand: boolean;
}

const DETAIL_PRIORITY: Readonly<Record<string, number>> = {
  Running: 0,
  Model: 1,
  Input: 2,
  Folder: 3,
  Process: 4,
  "Pane ID": 5,
  Terminal: 6,
  "Last activity": 7,
  "State changed": 8,
  "Session started": 9,
  "Cache cold": 10,
};

const MONO_DETAIL_LABELS = new Set(["Model", "Folder", "Process", "Pane ID", "Terminal"]);

function orderDetailLines(lines: readonly DetailLine[]): DetailLine[] {
  return [...lines].sort((a, b) => (DETAIL_PRIORITY[a.label] ?? 99) - (DETAIL_PRIORITY[b.label] ?? 99));
}

function splitDetailNote(value: string): { primary: string; note: string | null } {
  const match = value.match(/^(.+?)\s+(\([^()]+\))$/);
  if (!match) return { primary: value, note: null };
  return { primary: match[1]!, note: match[2]! };
}

function muxProvidersIncludes(providers: ReadonlySet<string> | readonly string[], provider: string): boolean {
  for (const candidate of providers) {
    if (candidate === provider) return true;
  }
  return false;
}

/**
 * The remote-host setup/status card for a remote agent pane.
 * Plain remote shells (`agent.plain`) never attach Paseo chats, so they stay free of pairing prompts.
 */
function remotePaneBanner(
  agent: { plain: boolean; provider: string | null; cwd: string | null },
  remoteMachine: string | null,
  canNavigate: boolean,
  hasOpenAgent: boolean,
  remoteHosts: RemoteHostsState | null | undefined,
  remoteStatus: RemoteMachineStatus | undefined,
): RemotePaneBannerSpec | null {
  if (!remoteMachine || agent.plain) return null;
  const title = `Runs on ${remoteMachine}`;
  const defaultSetupText = `Attaching a new chat needs ${remoteMachine}'s own Paseo daemon. Run this on ${remoteMachine}, then connect Paseo to it.`;
  switch (remoteStatus?.kind) {
    case "ready": {
      if (hasOpenAgent || !canNavigate || !agent.provider) {
        return null;
      }
      const { muxProviders } = remoteStatus.target;
      if (muxProviders !== undefined && !muxProvidersIncludes(muxProviders, agent.provider)) {
        return {
          tone: "accent",
          title,
          text: `Paseo host ${remoteStatus.hostLabel} does not register ${agent.provider} yet. Update paseo-mux on ${remoteMachine} to attach a chat here.`,
          showInstallCommand: true,
        };
      }
      const reason = !agent.cwd
        ? "this pane has no working folder path"
        : "this pane's remote terminal ID could not be mapped to a local ID";
      return {
        tone: "accent",
        title,
        text: `Can't attach a chat on Paseo host ${remoteStatus.hostLabel} because ${reason}.`,
        showInstallCommand: false,
      };
    }
    case "loading":
      return {
        tone: "accent",
        title,
        text: `Checking Paseo host ${remoteStatus.hostLabel}…`,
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
        text: `Paseo host ${remoteStatus.hostLabel} is offline${detail}. Bring it online in Paseo to open or attach chats here.`,
        showInstallCommand: false,
      };
    }
    case "missing-plugin":
      return {
        tone: "accent",
        title,
        text: `Paseo host ${remoteStatus.hostLabel} is online, but paseo-mux is not installed there yet. Run this on ${remoteMachine} to open or attach chats here.`,
        showInstallCommand: true,
      };
    case "no-backend":
      return {
        tone: "accent",
        title,
        text: `paseo-mux on Paseo host ${remoteStatus.hostLabel} has no terminal backend available${remoteStatus.reason ? ` (${remoteStatus.reason})` : ""}. Make tmux, herdr-core or Rex (Experimental) reachable there to open or attach chats here.`,
        showInstallCommand: false,
      };
    case "ambiguous":
      return {
        tone: "warning",
        title,
        text: `Multiple Paseo hosts match ${remoteMachine}. Map ${remoteMachine} to one host or give it a unique name in Paseo.`,
        showInstallCommand: false,
      };
    case "query-error":
      return {
        tone: "warning",
        title,
        text: `Couldn't load chats from Paseo host ${remoteStatus.hostLabel} (${remoteStatus.error}).`,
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
            text: `Saved alias for ${remoteMachine} points to this host (${configuredAlias}), which isn't allowed. Map ${remoteMachine} to another Paseo host or remove the alias.`,
            showInstallCommand: false,
          };
        }
        if (configuredAlias) {
          return {
            tone: "warning",
            title,
            text: `${remoteMachine} is aliased to Paseo host ${configuredAlias}, which is not configured here. Pick another Paseo host or remove the alias.`,
            showInstallCommand: false,
          };
        }
        return {
          tone: "accent",
          title: `Connect ${remoteMachine} to open chats`,
          text: `No online Paseo host matched ${remoteMachine}. Map it to a connected host, or install Paseo and paseo-mux on ${remoteMachine}.`,
          showInstallCommand: true,
        };
      }
      return { tone: "accent", title: `Connect ${remoteMachine} to open chats`, text: defaultSetupText, showInstallCommand: true };
  }
}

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

/**
 * Everything about one pane that the row doesn't show: its structured facts, attach command, remote host pairing
 * (for remote agents), and destructive actions (restart, close pane). Desktop rows already display inline Chat and
 * Terminal actions; compact mobile sheets keep quick launch buttons here because mobile rows hide inline pills.
 */
export function PaneSheet({ item, onClose, skewMs, companion, remoteHosts, compact = false, stale = false, staleReason, theme, styles, navigation, onChanged }: {
  item: FlatAgent | null;
  onClose(): void;
  skewMs: number;
  companion?: CompanionNotice | null;
  remoteHosts?: RemoteHostsState | null;
  compact?: boolean;
  stale?: boolean;
  staleReason?: string | null;
  theme: Theme;
  styles: Styles;
  navigation: Navigation;
  onChanged(): void;
}) {
  const onOpenChange = useCallback((next: boolean) => { if (!next) onClose(); }, [onClose]);
  const headerIcon = item ? (
    item.agent.plain ? (
      <View style={styles.harnessBadge} accessibilityElementsHidden importantForAccessibility="no">
        <Icon name="Terminal" size={14} color={theme.colors.foregroundMuted} />
      </View>
    ) : (
      <HarnessBadge agent={item.agent} styles={styles} theme={theme} />
    )
  ) : undefined;
  return (
    <Modal title={item ? agentLabel(item.agent) : ""} icon={headerIcon} open={item !== null} onOpenChange={onOpenChange}>
      <Modal.Content>
        {item ? (
          <PaneSheetBody
            key={item.agent.terminalId}
            item={item}
            skewMs={skewMs}
            companion={companion ?? null}
            remoteHosts={remoteHosts ?? null}
            compact={compact}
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

function PaneSheetBody({ item, skewMs, companion, remoteHosts, compact, stale, staleReason, theme, styles, navigation, onChanged, onClose }: {
  item: FlatAgent; skewMs: number; companion: CompanionNotice | null; remoteHosts: RemoteHostsState | null; compact: boolean; stale: boolean; staleReason: string | null; theme: Theme; styles: Styles; navigation: Navigation; onChanged(): void; onClose(): void;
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
  const details = useMemo(() => orderDetailLines(detailLines(item, Date.now() + skewMs)), [item, skewMs]);
  const [confirmRestart, setConfirmRestart] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [archiveChat, setArchiveChat] = useState(true);
  const [confirmReplaceCompanion, setConfirmReplaceCompanion] = useState(false);
  const [showInstallCmd, setShowInstallCmd] = useState(false);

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
  const hasLinkedChats = !remoteMachine && (Boolean(agent.paseoAgentId) || duplicates.length > 0);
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

  const remoteBanner = remotePaneBanner(agent, remoteMachine, Boolean(navigation), Boolean(actions.openAgent), remoteHosts, remoteStatus);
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
  const finishedUnseen = isFinishedUnseen(agent);
  const statusBadgeLabel = agent.plain ? plainState(agent) : finishedUnseen ? "Finished" : statusLabel(agent.status);
  const statusBadgeTone = agent.plain ? "muted" : finishedUnseen ? "success" : statusTone(agent.status);
  const backend = backendOf(agent);
  const openChatLabel = opening ? "Opening…" : actions.openAgent === "bind" ? "Attach a chat" : "Open chat";
  const canRestart = actions.restart && ((!readOnly && !degraded) || idle);
  // Desktop rows already show inline Chat and Terminal pills; keep them in PaneSheet only on compact viewports.
  const showQuickOpenActions = compact;
  const showOpenAgentButton = showQuickOpenActions && Boolean(actions.openAgent);
  const showOpenTerminalButton = showQuickOpenActions && actions.openTerminal;
  const hasPrimaryActions = Boolean(showOpenAgentButton || showOpenTerminalButton || duplicates.length > 0);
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

  const remoteInstallCollapsible = Boolean(remoteBanner?.showInstallCommand && canMapHost);
  const remoteInstallVisible = Boolean(
    remoteBanner?.showInstallCommand && !mappingHost && (!remoteInstallCollapsible || showInstallCmd),
  );
  const remoteIconName = remoteBanner?.tone === "warning" ? "TriangleAlert" : "Info";
  const remoteIconTone = remoteBanner?.tone === "warning" ? styles.bannerIconWarning : styles.bannerIconAccent;
  const remoteIconColor = remoteBanner ? toneColor(theme, remoteBanner.tone) : theme.colors.foregroundMuted;
  const closeConfirmTitle = remoteMachine ? `Close ${label} on ${remoteMachine}?` : `Close ${label}?`;
  const closeConfirmWarning = closePaneWarningText(agent, remoteMachine, Boolean(actions.remoteAgentId));

  return (
    <>
      <View style={styles.sheetMetaRow}>
        <Badge label={statusBadgeLabel} tone={statusBadgeTone} dot={!agent.plain} styles={styles} />
        {!agent.plain && agent.harness ? (
          <Badge label={withExperimentalLabel(agent.harness, isExperimentalHarness(agent.provider) || isExperimentalHarness(agent.harness))} styles={styles} />
        ) : null}
        {backend ? (
          <Badge
            label={backendLabel(backend)}
            icon={<BackendIcon backend={backend} color={theme.colors.foregroundMuted} size={12} />}
            styles={styles}
          />
        ) : null}
        {remoteMachine ? <HostBadge host={remoteMachine} remote styles={styles} theme={theme} /> : null}
      </View>

      {hasPrimaryActions ? (
        <View style={styles.actions}>
          {showOpenAgentButton ? <Button kind="primary" label={openChatLabel} disabled={busy} onPress={() => open(agent, label)} styles={styles} /> : null}
          {showOpenTerminalButton ? (
            <Button kind={showOpenAgentButton ? "secondary" : "primary"} label={terminal.isPending ? "Opening…" : "Open in terminal"} disabled={busy} onPress={() => terminal.mutate({ agent, label, workspaceId: item.workspace.id }, { onSuccess: onClose })} styles={styles} />
          ) : null}
          {duplicates.length > 0 ? (
            <Button label={archive.isPending ? "Archiving…" : archiveDuplicatesLabel(duplicates.length)} disabled={busy} onPress={() => archive.mutate()} styles={styles} />
          ) : null}
        </View>
      ) : null}

      {remoteBanner ? (
        <View accessibilityRole="alert" style={styles.remoteCard}>
          <View style={styles.remoteCardHeader}>
            <View style={[styles.bannerIcon, remoteIconTone]} accessibilityElementsHidden importantForAccessibility="no">
              <Icon name={remoteIconName} size={14} color={remoteIconColor} />
            </View>
            <View style={styles.remoteCardBody}>
              <Text style={styles.bannerTitle}>{remoteBanner.title}</Text>
              <Text style={styles.bannerText}>{remoteBanner.text}</Text>
            </View>
          </View>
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
                {remoteInstallCollapsible ? (
                  <Button
                    kind="outline"
                    label={showInstallCmd ? "Hide install command" : "Show install command"}
                    onPress={() => setShowInstallCmd((prev) => !prev)}
                    styles={styles}
                  />
                ) : null}
              </View>
              <ErrorText error={remoteHosts?.aliasSaveError} styles={styles} />
            </>
          ) : null}
          {remoteInstallVisible ? (
            <View style={styles.codeBox}>
              <Text style={[styles.mono, styles.grow]} selectable>{PASEO_MUX_INSTALL_COMMAND}</Text>
              <Button label="Copy" accessibilityLabel="Copy setup command" onPress={() => copyText(PASEO_MUX_INSTALL_COMMAND)} styles={styles} />
            </View>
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
        <View style={styles.detailCard}>
          {details.map((line, index) => {
            const isMono = MONO_DETAIL_LABELS.has(line.label);
            const { primary, note } = splitDetailNote(line.value);
            return (
              <View key={line.label} style={[styles.detail, index > 0 && styles.detailDivider]}>
                <Text style={styles.detailLabel}>{line.label}</Text>
                <Text style={isMono ? styles.detailValueMono : styles.detailValue} selectable>
                  {primary}
                  {note ? <Text style={styles.detailValueNote}>{` ${note}`}</Text> : null}
                </Text>
              </View>
            );
          })}
        </View>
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
      ) : null}
    </>
  );
}
