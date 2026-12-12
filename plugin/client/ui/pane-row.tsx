import { memo, useCallback, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { usePaseo } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { agentLabel, backendLabel, deriveProject, errorMessage, harnessBadgeSpec, isFinishedUnseen, remoteHostOf, isLocalPiAgent, plainRowTitle, primaryRowAction, rowActions, statusLabel, type PrimaryRowAction } from "../helpers.js";
import { agentPlace } from "../../shared/labels.js";
import { rowTexts, rowTickIntervalMs } from "../row.js";
import { paneBackend, type FlatAgent } from "../view.js";
import { useOpenAgent, useOpenAgentInFlight, useOpenTerminal, useTick, type RemoteHostsState } from "./hooks.js";
import { BackendIcon, Badge, Button, ErrorText, HarnessBadge, IconButton, RowButton, StatusGlyph } from "./primitives.js";
import { toneColor, type Navigation, type Styles, type Theme, type WebPressableState } from "./styles.js";

/**
 * Non-breaking spaces keep `·` surrounded by whitespace inside flex-row `<Text numberOfLines={1}>` items on RN-Web,
 * where CSS `white-space: nowrap` trims leading/trailing collapsible ASCII spaces.
 */
const META_SEP = "\u00A0·\u00A0";

type RowMetaSlot = "project" | "host" | "harness" | "backend";

/**
 * Leaf clock for one visible pane row: owns `useTick` (one timer per active row, none for static/empty/filtered rows)
 * and renders the row's main `Pressable` (with its live screen-reader `accessibilityLabel`) plus line-2 metadata.
 * Keeping static leading/title elements as props lets ticks update both visible times and VoiceOver announcements
 * without re-rendering `PaneRow`, `WorkspaceSection`, or `MuxOverviewScreen`.
 */
export const PaneRowContent = memo(function PaneRowContent({
  item,
  label,
  remoteMachine,
  skewMs,
  compact,
  head,
  extraContext,
  pending,
  primary,
  busy,
  pressDisabled,
  actionHint,
  onPress,
  leading,
  titleRow,
  theme,
  styles,
}: {
  item: FlatAgent;
  label: string;
  remoteMachine: string | null;
  skewMs: number;
  compact: boolean;
  head: string | null;
  extraContext?: string | null;
  pending: string | null;
  primary: PrimaryRowAction;
  busy: boolean;
  pressDisabled: boolean;
  actionHint: string | undefined;
  onPress(): void;
  leading: ReactNode;
  titleRow: ReactNode;
  theme: Theme;
  styles: Styles;
}) {
  const nowMs = Date.now() + skewMs;
  const intervalMs = pending ? null : rowTickIntervalMs(item.agent, nowMs, compact);
  useTick(intervalMs);
  const { place, pin, times, headSuffix, alert, speech } = rowTexts(item, label, nowMs, {
    compact,
    grouped: true,
    extraContext,
  });
  const wideHead = head && headSuffix ? `${head} ${headSuffix}` : head;
  const line2Lead = [compact ? null : wideHead, place].filter(Boolean).join(" · ");
  const line2Pin = pin || null;
  const line2Tail = pending ?? (times || null);
  const hasLine2 = Boolean(line2Lead || line2Pin || line2Tail);
  return (
    <Pressable
      accessibilityRole={primary ? "button" : "text"}
      accessibilityState={primary ? { busy, disabled: busy } : undefined}
      aria-busy={primary ? busy : undefined}
      accessibilityLabel={remoteMachine ? `${speech}, on ${remoteMachine}` : speech}
      accessibilityHint={actionHint}
      disabled={pressDisabled}
      onPress={onPress}
      style={({ pressed, hovered, focused }: WebPressableState) => [
        styles.row,
        styles.grow,
        { gap: 10 },
        hovered && !pressDisabled && styles.surfaceHovered,
        focused && !pressDisabled && styles.focusedInset,
        pressed && !pressDisabled && styles.pressed,
      ]}
    >
      {leading}
      <View style={styles.paneMain}>
        {titleRow}
        {hasLine2 ? (
          <View style={styles.paneMeta}>
            {line2Lead ? (
              <Text style={[styles.muted, styles.paneMetaLead]} numberOfLines={1}>
                {line2Lead}
              </Text>
            ) : null}
            {line2Pin ? (
              <>
                {line2Lead ? <Text style={[styles.muted, styles.paneMetaTail]} numberOfLines={1}>{META_SEP}</Text> : null}
                <Text style={[styles.muted, styles.paneMetaPin]} numberOfLines={1}>
                  {line2Pin}
                </Text>
              </>
            ) : null}
            {line2Tail ? (
              <>
                {line2Lead || line2Pin ? <Text style={[styles.muted, styles.paneMetaTail]} numberOfLines={1}>{META_SEP}</Text> : null}
                <Text
                  style={[
                    styles.muted,
                    styles.paneMetaTail,
                    !pending && alert ? { color: toneColor(theme, "warning") } : undefined,
                  ]}
                  numberOfLines={1}
                >
                  {line2Tail}
                </Text>
              </>
            ) : null}
          </View>
        ) : null}
      </View>
    </Pressable>
  );
});

/**
 * One backend pane. Tapping it does the obvious thing (an agent: open its chat, attaching one if needed; a terminal: open
 * it), and "⋯" opens the pane's sheet with everything else. Wide rows also show inline action buttons; compact rows move
 * secondary buttons to the pane sheet so narrow screens keep room for the title. Live time/cache and screen-reader
 * updates run inside the memoised `PaneRowContent` leaf so clock ticks do not re-render the row or its section.
 */
export const PaneRow = memo(function PaneRow({ item, skewMs, first, showRowHost = false, showRowProject = false, showRowBackend = false, hideRowHarness = false, canEnablePiInput = false, remoteHosts, compact, theme, styles, navigation, onChanged, onMore, onClosePane }: {
  item: FlatAgent;
  skewMs: number;
  first: boolean;
  showRowHost?: boolean;
  showRowProject?: boolean;
  showRowBackend?: boolean;
  hideRowHarness?: boolean;
  canEnablePiInput?: boolean;
  remoteHosts?: RemoteHostsState | null;
  compact: boolean;
  theme: Theme;
  styles: Styles;
  navigation: Navigation;
  onChanged(): void;
  onMore(item: FlatAgent): void;
  onClosePane?(item: FlatAgent): void;
}) {
  const { agent } = item;
  const paseo = usePaseo();
  const toast = useToast();
  const label = agentLabel(agent);
  const remoteMachine = remoteHostOf(agent.terminalId);
  const remoteStatus = remoteMachine ? remoteHosts?.byMachine.get(remoteMachine) : undefined;
  const { link, open } = useOpenAgent(navigation, onChanged, remoteHosts);
  // Also true while the pane's sheet (or anything else) is attaching a chat to it, so the row shows that open too.
  const openInFlight = useOpenAgentInFlight(agent.terminalId);
  const opening = link.isPending || openInFlight;
  const terminal = useOpenTerminal(navigation);
  const linkError = link.error ? `Couldn't open a chat: ${errorMessage(link.error)}` : null;
  const actions = rowActions(agent, {
    canNavigate: Boolean(navigation),
    remoteTarget: remoteStatus?.kind === "ready" ? remoteStatus.target : null,
    remoteLoading: remoteStatus?.kind === "loading",
    currentServerId: remoteHosts?.currentServerId,
  });
  const primary = primaryRowAction(actions);
  // Until the remote host's chats load, the tap waits (disabled, "Checking …") instead of opening the terminal.
  const checkingRemote = primary === "remoteLoading" && remoteStatus?.kind === "loading" ? `Checking ${remoteStatus.hostLabel}…` : null;
  // When attaching fails, Paseo's own Import session lists the agent under the same name.
  const importInstead = useMutation({
    mutationFn: async () => {
      if (!agent.cwd) throw new Error("This agent has no folder path");
      return (await paseo.workspaces.open(agent.cwd)).id;
    },
    onSuccess: (workspaceId) => {
      toast.show(`In the workspace's Import session list, pick “${label}” (${agentPlace(agent.harness ?? agent.kind, agent.paneId)})`, { variant: "info" });
      navigation?.openWorkspace({ workspaceId });
    },
  });
  const busy = opening || terminal.isPending || importInstead.isPending;
  const openTerminal = terminal.mutate;
  const press = useCallback(() => {
    if (busy) return;
    if (primary === "openAgent") open(agent, label);
    else if (primary === "openTerminal") openTerminal({ agent, label, workspaceId: item.workspace.id });
  }, [busy, primary, open, agent, label, openTerminal, item.workspace.id]);
  const showEnableInput = !compact && canEnablePiInput && (agent.inputMode === "degraded" || agent.inputReady === false) && isLocalPiAgent(agent);
  const enableInputButton = showEnableInput ? (
    <RowButton
      key="enable-input"
      label="Enable input"
      accessibilityLabel={`Enable input for ${label}`}
      warn
      disabled={busy}
      onPress={() => onMore(item)}
      styles={styles}
    />
  ) : null;
  const chatButton = !compact && actions.openAgent ? (
    <RowButton
      key="chat"
      label={opening ? "Opening…" : actions.openAgent === "bind" ? "Attach chat" : "Open chat"}
      accessibilityLabel={`${actions.openAgent === "bind" ? "Attach a chat to" : "Open chat for"} ${label}`}
      on={primary === "openAgent"}
      disabled={busy}
      onPress={() => open(agent, label)}
      styles={styles}
    />
  ) : null;
  const terminalButton = !compact && actions.openTerminal ? (
    <RowButton
      key="terminal"
      label={terminal.isPending ? "Opening…" : "Open terminal"}
      accessibilityLabel={`Open ${label} in a terminal`}
      on={primary === "openTerminal"}
      disabled={busy}
      onPress={() => terminal.mutate({ agent, label, workspaceId: item.workspace.id })}
      styles={styles}
    />
  ) : null;
  const inline = compact ? [] : [enableInputButton, chatButton, terminalButton];

  const plainTitle = agent.plain ? plainRowTitle(agent, label) : null;
  const title = plainTitle ? plainTitle.name ?? plainTitle.state : label;
  // On compact phones `HarnessBadge` already identifies the harness; hide the redundant text label so the title has room.
  const harnessLabel = compact || hideRowHarness ? null : (harnessBadgeSpec(agent)?.label ?? null);
  const harness = harnessLabel && harnessLabel.trim().toLowerCase() !== title.trim().toLowerCase() ? harnessLabel : null;
  const rowProject = showRowProject ? deriveProject(item.workspace, agent.cwd).name : null;
  const rowHost = showRowHost && remoteMachine ? remoteMachine : null;
  const rowBackend = showRowBackend ? paneBackend(agent, item.workspace) : null;
  // Cap line-1 metadata labels so the title never gets squeezed (<=1 on compact, <=2 on wide); overflow moves to line 2.
  const maxLine1Meta = compact ? 1 : 2;
  const line1Slots = new Set<RowMetaSlot>();
  const line2Extras: string[] = [];
  const metaCandidates: Array<{ slot: RowMetaSlot; line2Text: string | null }> = [
    ...(rowProject ? [{ slot: "project" as const, line2Text: rowProject }] : []),
    ...(rowHost ? [{ slot: "host" as const, line2Text: rowHost }] : []),
    ...(harness ? [{ slot: "harness" as const, line2Text: null }] : []),
    ...(rowBackend ? [{ slot: "backend" as const, line2Text: backendLabel(rowBackend) }] : []),
  ];
  for (const candidate of metaCandidates) {
    if (line1Slots.size < maxLine1Meta) {
      line1Slots.add(candidate.slot);
    } else if (candidate.line2Text) {
      line2Extras.push(candidate.line2Text);
    }
  }
  const line1Harness = line1Slots.has("harness") ? harness : null;
  const line1Project = line1Slots.has("project") ? rowProject : null;
  const line1Host = line1Slots.has("host") ? rowHost : null;
  const line1Backend = line1Slots.has("backend") ? rowBackend : null;
  const extraContext = line2Extras.length > 0 ? line2Extras.join(" · ") : null;
  // Compact rows already lead with the status word (see rowTexts); wide rows add it here.
  const finishedUnseen = isFinishedUnseen(agent);
  const head = agent.plain ? (plainTitle?.name ? plainTitle.state : null) : finishedUnseen ? "Finished" : statusLabel(agent.status);
  const pending = opening ? "Opening chat…" : terminal.isPending ? "Opening terminal…" : checkingRemote;
  const pressDisabled = !primary || busy || primary === "remoteLoading";
  const actionHint =
    primary === "openAgent"
      ? actions.openAgent === "open"
        ? "Opens its chat"
        : "Attaches a chat"
      : primary === "openTerminal"
        ? "Opens the terminal"
        : primary === "remoteLoading"
          ? "Checking the remote host for its chat"
          : undefined;
  const leading = (
    <>
      <StatusGlyph status={agent.status} plain={agent.plain} styles={styles} theme={theme} />
      <HarnessBadge agent={agent} styles={styles} theme={theme} />
    </>
  );
  const titleRow = (
    <View style={styles.paneTitleRow}>
      {finishedUnseen ? (
        <View style={styles.unseenDot} testID="mux-unseen-dot" accessibilityElementsHidden importantForAccessibility="no" />
      ) : null}
      <Text style={styles.paneTitle} numberOfLines={1}>{title}</Text>
      {line1Harness ? <Text style={styles.paneHarness} numberOfLines={1}>{line1Harness}</Text> : null}
      {line1Project ? <Badge label={line1Project} size="xs" styles={styles} style={styles.paneMetaBadge} /> : null}
      {line1Host ? <Badge label={line1Host} tone="accent" size="xs" styles={styles} style={styles.paneHostBadge} /> : null}
      {line1Backend ? (
        <Badge
          label={backendLabel(line1Backend)}
          size="xs"
          icon={<BackendIcon backend={line1Backend} color={theme.colors.foregroundMuted} size={11} />}
          styles={styles}
          style={styles.paneMetaBadge}
        />
      ) : null}
    </View>
  );

  return (
    <View style={first ? undefined : styles.paneRowDivider}>
      <View style={styles.paneRow}>
        <PaneRowContent
          item={item}
          label={label}
          remoteMachine={remoteMachine}
          skewMs={skewMs}
          compact={compact}
          head={head}
          extraContext={extraContext}
          pending={pending}
          primary={primary}
          busy={busy || primary === "remoteLoading"}
          pressDisabled={pressDisabled}
          actionHint={actionHint}
          onPress={press}
          leading={leading}
          titleRow={titleRow}
          theme={theme}
          styles={styles}
        />
        {inline.some(Boolean) ? <View style={styles.row}>{inline}</View> : null}
        {!compact && actions.closePane && onClosePane ? (
          <IconButton icon="X" label={`Close ${label}`} disabled={busy} onPress={() => onClosePane(item)} styles={styles} />
        ) : null}
        <IconButton icon="Ellipsis" label={`More for ${label}`} onPress={() => onMore(item)} styles={styles} />
      </View>
      {linkError || terminal.error || importInstead.error ? (
        <View style={styles.rowNote}>
          {linkError ? <ErrorText error={linkError} styles={styles} /> : null}
          {link.error && !remoteMachine && agent.cwd && navigation ? (
            <View style={styles.wrap}>
              <Button label="Import it instead" disabled={busy} onPress={() => importInstead.mutate()} styles={styles} />
            </View>
          ) : null}
          <ErrorText error={terminal.error ? errorMessage(terminal.error) : null} styles={styles} />
          <ErrorText error={importInstead.error ? errorMessage(importInstead.error) : null} styles={styles} />
        </View>
      ) : null}
    </View>
  );
});
