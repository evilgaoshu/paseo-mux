import { useCallback, useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useIsMutating, useMutation } from "@tanstack/react-query";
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
  isFinishedUnseen,
  remoteHostOf,
  PASEO_MUX_INSTALL_COMMAND,
  isLocalPiAgent,
  plainState,
  rowActions,
  statusLabel,
  type CompanionNotice,
} from "../helpers.js";
import { detailLines } from "../row.js";
import type { FlatAgent } from "../view.js";
import { useCopyText, useInstallCompanion, useMarkPaneSeen, useOpenAgent, useOpenAgentInFlight, useOpenTerminal, type RemoteHostsState, type RemoteMachineStatus } from "./hooks.js";
import { Banner, Button, ErrorText, SheetSection } from "./primitives.js";
import type { Navigation, Styles, Theme } from "./styles.js";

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
        // Hosts match on their exact label (or server ID): a host added as e.g. `user@10.0.0.5` never matches
        // `homelab`, and reinstalling paseo-mux there wouldn't fix that, so point at the label first.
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

/**
 * Everything about one pane that the row doesn't show: its facts, the attach command, and the less common actions
 * (open in terminal, restart, archive duplicate chats). Restart is the one destructive step, so it asks first, in place.
 */
export function PaneSheet({ item, onClose, skewMs, companion, remoteHosts, theme, styles, navigation, onChanged }: {
  item: FlatAgent | null;
  onClose(): void;
  skewMs: number;
  companion?: CompanionNotice | null;
  remoteHosts?: RemoteHostsState | null;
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
          <PaneSheetBody key={item.agent.terminalId} item={item} skewMs={skewMs} companion={companion ?? null} remoteHosts={remoteHosts ?? null} theme={theme} styles={styles} navigation={navigation} onChanged={onChanged} onClose={onClose} />
        ) : null}
      </Modal.Content>
    </Modal>
  );
}

function PaneSheetBody({ item, skewMs, companion, remoteHosts, theme, styles, navigation, onChanged, onClose }: {
  item: FlatAgent; skewMs: number; companion: CompanionNotice | null; remoteHosts: RemoteHostsState | null; theme: Theme; styles: Styles; navigation: Navigation; onChanged(): void; onClose(): void;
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
  const [confirmReplaceCompanion, setConfirmReplaceCompanion] = useState(false);

  const ready = useRpc(muxChatReadyRpc);
  const restartRpc = useRpc(muxAgentRestartRpc);
  const markPaneSeen = useMarkPaneSeen();
  const restartMutationKey = useMemo(() => ["mux", "restart", agent.terminalId] as const, [agent.terminalId]);
  const restart = useMutation({
    mutationKey: restartMutationKey,
    mutationFn: () => restartRpc({ terminalId: agent.terminalId, paneId: agent.paneId }),
    onSuccess: async () => {
      markPaneSeen({ terminalId: agent.terminalId });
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
    // The toast is the only restart error surface: it still shows if the sheet was closed while restarting.
    onError: (error) => toast.error(errorMessage(error)),
  });
  const restartInFlight = useIsMutating({ mutationKey: restartMutationKey }) > 0;
  const restarting = restart.isPending || restartInFlight;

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

  const copyText = useCopyText();
  const installCompanion = useInstallCompanion();

  const remoteBanner = remotePaneBanner(agent, remoteMachine, Boolean(navigation), Boolean(actions.openAgent), actions.openTerminal, remoteHosts, remoteStatus);
  const piCompanion = isLocalPiAgent(agent) ? companion : null;
  const replacingCompanion = piCompanion?.action === "replace";
  const confirmingReplaceCompanion = replacingCompanion && confirmReplaceCompanion;
  useEffect(() => {
    if (!replacingCompanion) setConfirmReplaceCompanion(false);
  }, [replacingCompanion, agent.terminalId]);
  const busy = opening || terminal.isPending || restarting || archive.isPending || installCompanion.isPending;
  const summary = [
    agent.plain ? plainState(agent) : isFinishedUnseen(agent) ? "Finished" : statusLabel(agent.status),
    agent.harness,
    backendLabel(backendOf(agent)),
    remoteMachine ? `on ${remoteMachine}` : null,
    agent.model,
  ].filter(Boolean).join(" · ");
  const openChatLabel = opening ? "Opening…" : actions.openAgent === "bind" ? "Attach a chat" : "Open chat";
  const canRestart = actions.restart && ((!readOnly && !degraded) || idle);

  return (
    <>
      <Text style={styles.muted}>{summary}</Text>

      {remoteBanner ? (
        <Banner tone={remoteBanner.tone} title={remoteBanner.title} styles={styles} theme={theme}>
          <Text style={styles.muted}>{remoteBanner.text}</Text>
          {remoteBanner.showInstallCommand ? (
            <View style={styles.codeBox}>
              <Text style={[styles.mono, styles.grow]} selectable numberOfLines={2}>{PASEO_MUX_INSTALL_COMMAND}</Text>
              <Button label="Copy" accessibilityLabel="Copy setup command" onPress={() => copyText(PASEO_MUX_INSTALL_COMMAND)} styles={styles} />
            </View>
          ) : null}
        </Banner>
      ) : null}

      {piCompanion ? (
        <Banner
          tone="warning"
          title={piCompanion.title}
          styles={styles}
          theme={theme}
          action={piCompanion.action && piCompanion.actionLabel && !confirmingReplaceCompanion ? (
            <Button
              kind={replacingCompanion ? "destructive" : "primary"}
              label={installCompanion.isPending ? (replacingCompanion ? "Replacing…" : "Installing…") : piCompanion.actionLabel}
              disabled={busy}
              onPress={replacingCompanion ? () => setConfirmReplaceCompanion(true) : () => installCompanion.mutate(piCompanion.action!)}
              styles={styles}
            />
          ) : undefined}
        >
          {piCompanion.text}
        </Banner>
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
                  installCompanion.mutate("replace", { onSuccess: () => setConfirmReplaceCompanion(false) });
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
      {degraded ? (
        <Banner tone="warning" title="Degraded input (backend fallback)" styles={styles} theme={theme}>
          {actions.restart
            ? (idle
              ? "Pi's input companion is not active for this process, so Paseo is falling back to raw backend input without terminal draft/dialog guards or live model switching. Unsent text typed in Pi's terminal could be combined with prompts from Paseo. Run /reload in Pi or restart it to enable the companion."
              : "Pi's input companion is not active for this process, so Paseo is falling back to raw backend input without terminal draft/dialog guards or live model switching. Unsent text typed in Pi's terminal could be combined with prompts from Paseo. Run /reload in Pi or restart once it's idle.")
            : "Pi's input companion is not active for this process, so Paseo is falling back to raw backend input without terminal draft/dialog guards or live model switching. Unsent text typed in Pi's terminal could be combined with prompts from Paseo."}
        </Banner>
      ) : null}
      {readOnly ? (
        <Banner tone="warning" title="Read-only" styles={styles} theme={theme}>
          {actions.restart ? (idle ? "Paseo can't verify live input for this agent. Restart it to enable input." : "Paseo can't verify live input for this agent. Restart becomes available once it's idle.") : "Paseo can't verify live input for this agent."}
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
          <Button
            label={restarting ? "Restarting…" : readOnly ? "Restart to enable input" : degraded ? "Restart to enable companion" : "Restart agent"}
            disabled={busy}
            onPress={() => {
              if (restarting) return;
              setConfirmRestart(true);
            }}
            styles={styles}
          />
        ) : null}
        {duplicates.length > 0 ? (
          <Button label={archive.isPending ? "Archiving…" : archiveDuplicatesLabel(duplicates.length)} disabled={busy} onPress={() => archive.mutate()} styles={styles} />
        ) : null}
      </View>

      {confirmRestart ? (
        <Banner tone="danger" title={`Restart ${label}?`} styles={styles} theme={theme}
          action={(
            <>
              <Button
                kind="destructive"
                label={restarting ? "Restarting…" : "Restart"}
                disabled={restarting}
                onPress={() => {
                  if (restarting) return;
                  restart.mutate();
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
    </>
  );
}
