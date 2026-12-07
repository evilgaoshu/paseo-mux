import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { copyText, Modal, useToast } from "@getpaseo/plugin/client/react-native";
import { useMutation } from "@tanstack/react-query";
import { muxAgentRestartRpc, muxChatReadyRpc, muxDuplicatesArchiveRpc, muxOverviewRpc } from "../../shared/rpc.js";
import { bindMuxChat } from "../actions.js";
import {
  agentLabel,
  archiveDuplicatesLabel,
  archiveFailureMessage,
  backendLabel,
  backendOf,
  duplicateArchiveSkippedMessage,
  duplicateChatsToArchive,
  errorMessage,
  freshDuplicatesToArchive,
  herdrCoreMachine,
  PASEO_MUX_INSTALL_COMMAND,
  plainState,
  rowActions,
  statusLabel,
} from "../helpers.js";
import { detailLines } from "../row.js";
import type { FlatAgent } from "../view.js";
import { useOpenAgent, useOpenTerminal } from "./hooks.js";
import { Banner, Button, ErrorText, SheetSection } from "./primitives.js";
import type { Navigation, Styles, Theme } from "./styles.js";

/**
 * Everything about one pane that the row doesn't show: its facts, the attach command, and the less common actions
 * (open in terminal, restart, archive duplicate chats). Restart is the one destructive step, so it asks first, in place.
 */
export function PaneSheet({ item, onClose, nowMs, theme, styles, navigation, onChanged }: {
  item: FlatAgent | null;
  onClose(): void;
  nowMs: number;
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
          <PaneSheetBody key={item.agent.terminalId} item={item} nowMs={nowMs} theme={theme} styles={styles} navigation={navigation} onChanged={onChanged} onClose={onClose} />
        ) : null}
      </Modal.Content>
    </Modal>
  );
}

function PaneSheetBody({ item, nowMs, theme, styles, navigation, onChanged, onClose }: {
  item: FlatAgent; nowMs: number; theme: Theme; styles: Styles; navigation: Navigation; onChanged(): void; onClose(): void;
}) {
  const { agent } = item;
  const paseo = usePaseo();
  const toast = useToast();
  const label = agentLabel(agent);
  const actions = rowActions(agent, { canNavigate: Boolean(navigation) });
  const readOnly = agent.inputReady === false;
  const idle = agent.status === "idle" || agent.status === "done";
  const { link, open } = useOpenAgent(navigation, onChanged);
  const terminal = useOpenTerminal(navigation);
  const details = useMemo(() => detailLines(item, nowMs), [item, nowMs]);
  const [confirmRestart, setConfirmRestart] = useState(false);

  const ready = useRpc(muxChatReadyRpc);
  const restartRpc = useRpc(muxAgentRestartRpc);
  const restart = useMutation({
    mutationFn: () => restartRpc({ terminalId: agent.terminalId, paneId: agent.paneId }),
    onSuccess: async () => {
      toast.show("Restarted; input is enabled", { variant: "success" });
      onChanged();
      // The old chat stays read-only (it was frozen): open a fresh one on the same conversation and archive the old one.
      if (agent.paseoAgentId && navigation) {
        try {
          const fresh = await bindMuxChat(paseo, ready, agent, label);
          await paseo.agents.ref(agent.paseoAgentId).archive().catch(() => undefined);
          navigation.openAgent({ agentId: fresh });
        } catch (error) {
          toast.error(`Restarted, but couldn't reopen the chat: ${errorMessage(error)}`);
        }
      }
      onClose();
    },
  });

  const duplicates = duplicateChatsToArchive(agent);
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

  const copy = useCallback(async () => {
    try {
      await copyText(agent.attachCommand);
      toast.show("Copied", { variant: "success" });
    } catch {
      toast.error("Couldn't copy. Select the text instead.");
    }
  }, [agent.attachCommand, toast]);

  const copyInstall = useCallback(async () => {
    try {
      await copyText(PASEO_MUX_INSTALL_COMMAND);
      toast.show("Copied install command", { variant: "success" });
    } catch {
      toast.error("Couldn't copy. Select the text instead.");
    }
  }, [toast]);

  const remoteMachine = herdrCoreMachine(agent.terminalId);
  const busy = link.isPending || terminal.isPending || restart.isPending || archive.isPending;
  const summary = [
    agent.plain ? plainState(agent) : statusLabel(agent.status),
    agent.harness,
    backendLabel(backendOf(agent)),
    remoteMachine ? `remote: ${remoteMachine}` : null,
    agent.model,
  ].filter(Boolean).join(" · ");
  const openChatLabel = link.isPending ? "Opening…" : actions.openAgent === "bind" ? "Attach a chat" : "Open chat";
  const canRestart = actions.restart && (!readOnly || idle);

  return (
    <>
      <Text style={styles.muted}>{summary}</Text>

      {remoteMachine ? (
        <Banner
          tone="accent"
          title={`Remote machine (${remoteMachine})`}
          styles={styles}
          theme={theme}
          action={<Button label="Copy install command" onPress={copyInstall} styles={styles} />}
        >
          {`This pane runs on ${remoteMachine}, so local chat is disabled. Attach to its terminal below, or run Paseo daemon with paseo-mux on ${remoteMachine} and connect to it directly.`}
        </Banner>
      ) : null}

      {readOnly ? (
        <Banner tone="warning" title="Read-only" styles={styles} theme={theme}>
          {agent.canRestart ? (idle ? "Paseo can't verify live input for this agent. Restart it to enable input." : "Paseo can't verify live input for this agent. Restart becomes available once it's idle.") : "Paseo can't verify live input for this agent."}
        </Banner>
      ) : null}
      {!agent.plain && !agent.provider ? <Text style={styles.muted}>No Mux provider handles this agent kind; you can still open its terminal.</Text> : null}
      {duplicates.length > 0 ? <Text style={styles.muted}>More than one chat is attached to this agent. The newest one opens from the list.</Text> : null}

      <View style={styles.actions}>
        {actions.openAgent ? <Button kind="primary" label={openChatLabel} disabled={busy} onPress={() => open(agent, label)} styles={styles} /> : null}
        {actions.openTerminal ? (
          <Button kind={actions.openAgent ? "secondary" : "primary"} label={terminal.isPending ? "Opening…" : "Open in terminal"} disabled={busy} onPress={() => terminal.mutate({ agent, label, workspaceId: item.workspace.id })} styles={styles} />
        ) : null}
        {canRestart && !confirmRestart ? (
          <Button label={readOnly ? "Restart to enable input" : "Restart agent"} disabled={busy} onPress={() => setConfirmRestart(true)} styles={styles} />
        ) : null}
        {duplicates.length > 0 ? (
          <Button label={archive.isPending ? "Archiving…" : archiveDuplicatesLabel(duplicates.length)} disabled={busy} onPress={() => archive.mutate()} styles={styles} />
        ) : null}
      </View>

      {confirmRestart ? (
        <Banner tone="danger" title={`Restart ${label}?`} styles={styles} theme={theme}
          action={(
            <>
              <Button kind="destructive" label={restart.isPending ? "Restarting…" : "Restart"} disabled={restart.isPending} onPress={() => restart.mutate()} styles={styles} />
              <Button label="Cancel" disabled={restart.isPending} onPress={() => setConfirmRestart(false)} styles={styles} />
            </>
          )}
        >
          {`${agent.harness ?? "The agent"} quits and resumes this same conversation in the same pane. Anything typed in its terminal but not sent is lost.`}
        </Banner>
      ) : null}

      <ErrorText error={link.error ? `Couldn't open a chat: ${errorMessage(link.error)}` : null} styles={styles} />
      <ErrorText error={terminal.error ? errorMessage(terminal.error) : null} styles={styles} />
      <ErrorText error={restart.error ? errorMessage(restart.error) : null} styles={styles} />

      {agent.attachCommand ? (
        <SheetSection label="Attach from any terminal" styles={styles}>
          <View style={styles.codeBox}>
            <Text style={[styles.mono, styles.grow]} selectable numberOfLines={2}>{agent.attachCommand}</Text>
            <Button label="Copy" onPress={copy} styles={styles} />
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
    </>
  );
}
