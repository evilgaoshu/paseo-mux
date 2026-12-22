import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { isExperimentalHarness, withExperimentalLabel } from "../../shared/experimental.js";
import { muxDuplicatesArchiveRpc, muxOverviewRpc } from "../../shared/rpc.js";
import {
  agentLabel, archiveDuplicatesLabel, archiveFailureMessage, backendLabel, backendOf,
  duplicateArchiveSkippedMessage, duplicateChatsToArchive, errorMessage, freshDuplicatesToArchive,
  isFinishedUnseen, isLocalPiAgent, plainState, remoteHostOf, rowActions, statusLabel, statusTone,
  type CompanionNotice,
} from "../helpers.js";
import { detailLines, type DetailLine } from "../row.js";
import type { FlatAgent } from "../view.js";
import { useCopyText, useInstallCompanion, useOpenAgent, useOpenAgentInFlight, useOpenTerminal, type RemoteHostsState } from "./hooks.js";
import { PaneSheetDangerZone, useClosePane, useRestartAgent } from "./pane-sheet-danger-zone.js";
import { PaneSheetInputNotice } from "./pane-sheet-input-notice.js";
import { PaneSheetRemoteCard } from "./pane-sheet-remote-card.js";
import { BackendIcon, Badge, Button, ErrorText, HarnessBadge, HostBadge, SheetSection } from "./primitives.js";
import type { Navigation, Styles, Theme } from "./styles.js";

const DETAIL_PRIORITY: Readonly<Record<string, number>> = {
  Running: 0,
  "Background shells": 0.5,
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

  const { restart, restarting } = useRestartAgent(agent.terminalId, navigation, onChanged, onClose);
  const { closePane, closing, unverifiedReason, clearUnverified } = useClosePane(agent, onChanged, onClose);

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

  const localPi = isLocalPiAgent(agent);
  const piCompanion = localPi ? companion : null;
  const busy = opening || terminal.isPending || restarting || closing || archive.isPending || installCompanion.isPending;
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

      <PaneSheetRemoteCard
        agent={agent}
        remoteMachine={remoteMachine}
        canNavigate={Boolean(navigation)}
        hasOpenAgent={Boolean(actions.openAgent)}
        remoteHosts={remoteHosts}
        remoteStatus={remoteStatus}
        onCopyText={copyText}
        theme={theme}
        styles={styles}
      />

      <PaneSheetInputNotice
        agent={agent}
        piCompanion={piCompanion}
        localPi={localPi}
        degraded={degraded}
        readOnly={readOnly}
        idle={idle}
        canRestartAction={actions.restart}
        busy={busy}
        installCompanion={installCompanion}
        theme={theme}
        styles={styles}
      />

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

      <PaneSheetDangerZone
        agent={agent}
        label={label}
        remoteMachine={remoteMachine}
        hasRemoteChat={Boolean(actions.remoteAgentId)}
        hasLinkedChats={hasLinkedChats}
        archiveLinkedLabel={archiveLinkedLabel}
        hasPiCompanion={Boolean(piCompanion)}
        degraded={degraded}
        readOnly={readOnly}
        canRestart={canRestart}
        canClosePane={actions.closePane}
        busy={busy}
        stale={stale}
        staleReason={staleReason}
        restart={restart}
        restarting={restarting}
        closePane={closePane}
        closing={closing}
        unverifiedReason={unverifiedReason}
        clearUnverified={clearUnverified}
        theme={theme}
        styles={styles}
      />
    </>
  );
}
