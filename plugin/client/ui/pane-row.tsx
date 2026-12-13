import { memo, useCallback, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { usePaseo } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { agentLabel, agentRowSummary, errorMessage, harnessBadgeSpec, isFinishedUnseen, remoteHostOf, statusLabel } from "../helpers.js";
import { backendLabel } from "../helpers-backend.js";
import { isLocalPiAgent } from "../helpers-companion.js";
import { deriveProject, plainRowTitle } from "../helpers-place.js";
import { primaryRowAction, rowActions, type PrimaryRowAction } from "../helpers-row-actions.js";
import { EXPERIMENTAL_TAG } from "../../shared/experimental.js";
import { agentPlace } from "../../shared/labels.js";
import { rowTexts, rowTickIntervalMs } from "../row.js";
import { paneBackend, type FlatAgent } from "../view.js";
import { isPointerOnlyFocus } from "./focus-visible.js";
import { useOpenAgent, useOpenAgentInFlight, useOpenTerminal, useTick, type RemoteHostsState } from "./hooks.js";
import { BackendIcon, Badge, Button, ErrorText, HarnessBadge, IconButton, RowButton } from "./primitives.js";
import { toneColor, type Navigation, type Styles, type Theme } from "./styles.js";

/**
 * Non-breaking spaces keep `·` surrounded by whitespace inside flex-row `<Text numberOfLines={1}>` items on RN-Web,
 * where CSS `white-space: nowrap` trims leading/trailing collapsible ASCII spaces.
 */
const META_SEP = "\u00A0·\u00A0";

type RowMetaSlot = "project" | "host" | "harness" | "experimental" | "backend";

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
  onFocusChange,
  onPressChange,
  leading,
  titleRow,
  summaryRow,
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
  onFocusChange?(focused: boolean): void;
  onPressChange?(pressed: boolean): void;
  leading: ReactNode;
  titleRow: ReactNode;
  /** Optional extra summary line directly below the title (slot for decision/reply summaries). */
  summaryRow?: ReactNode;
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
  const rowSummary = agentRowSummary(item.agent);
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
      onFocus={onFocusChange ? (event: unknown) => onFocusChange(!isPointerOnlyFocus(event)) : undefined}
      onBlur={onFocusChange ? () => onFocusChange(false) : undefined}
      onPressIn={onPressChange ? () => onPressChange(true) : undefined}
      onPressOut={onPressChange ? () => onPressChange(false) : undefined}
      style={[
        styles.row,
        styles.grow,
        { gap: 10, alignSelf: "stretch" as const, outlineWidth: 0, outlineColor: "transparent" },
      ]}
    >
      {leading}
      <View style={styles.paneMain}>
        {titleRow}
        {summaryRow !== undefined ? (
          summaryRow
        ) : rowSummary ? (
          <Text style={[styles.muted, styles.paneSummary]} numberOfLines={1} testID="mux-row-summary">
            {rowSummary.text}
          </Text>
        ) : null}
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
export const PaneRow = memo(function PaneRow({ item, skewMs, first, showRowHost = false, showRowProject = false, showRowBackend = false, hideRowHarness = false, hideRowExperimental = false, canEnablePiInput = false, summaryRow, remoteHosts, compact, theme, styles, navigation, onChanged, onMore }: {
  item: FlatAgent;
  skewMs: number;
  first: boolean;
  showRowHost?: boolean;
  showRowProject?: boolean;
  showRowBackend?: boolean;
  hideRowHarness?: boolean;
  hideRowExperimental?: boolean;
  canEnablePiInput?: boolean;
  /** Optional extra summary line rendered under the title (e.g. pending decision or last reply). */
  summaryRow?: ReactNode;
  remoteHosts?: RemoteHostsState | null;
  compact: boolean;
  theme: Theme;
  styles: Styles;
  navigation: Navigation;
  onChanged(): void;
  onMore(item: FlatAgent): void;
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
  const [rowHovered, setRowHovered] = useState(false);
  const [rowFocused, setRowFocused] = useState(false);
  const [rowPressed, setRowPressed] = useState(false);
  const handleRowPointerEnter = useCallback(() => setRowHovered(true), []);
  const handleRowPointerLeave = useCallback(() => {
    setRowHovered(false);
    setRowPressed(false);
  }, []);
  const handleRowFocusChange = useCallback((focused: boolean) => setRowFocused(focused), []);
  const handleRowPressChange = useCallback((pressed: boolean) => setRowPressed(pressed), []);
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
      icon={<Icon name="Zap" size={12} color={toneColor(theme, "warning")} />}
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
      icon={<Icon name="MessageSquare" size={12} color={toneColor(theme, "accent")} />}
      label={opening ? "Opening…" : "Chat"}
      accessibilityLabel={`${opening ? "Opening " : ""}Chat for ${label}`}
      on
      disabled={busy}
      onPress={() => open(agent, label)}
      styles={styles}
    />
  ) : null;
  const terminalButton = !compact && actions.openTerminal ? (
    <RowButton
      key="terminal"
      icon={<Icon name="Terminal" size={12} color={theme.colors.foregroundMuted} />}
      label={terminal.isPending ? "Opening…" : "Terminal"}
      accessibilityLabel={`${terminal.isPending ? "Opening " : ""}Terminal for ${label}`}
      disabled={busy}
      onPress={() => terminal.mutate({ agent, label, workspaceId: item.workspace.id })}
      styles={styles}
    />
  ) : null;
  const inline = compact ? [] : [enableInputButton, chatButton, terminalButton];

  const plainTitle = agent.plain ? plainRowTitle(agent, label) : null;
  const title = plainTitle ? plainTitle.name ?? plainTitle.state : label;
  // On compact phones `HarnessBadge` already identifies the harness; hide the redundant text label so the title has room,
  // and omit redundant agent label when the cleaned title already names the agent or harness.
  const badgeSpec = harnessBadgeSpec(agent);
  const harnessLabel = compact || hideRowHarness ? null : (badgeSpec?.label ?? null);
  const normalizedTitle = title.trim().toLowerCase();
  const normalizedKind = agent.kind?.trim().toLowerCase() ?? "";
  const normalizedHarness = harnessLabel?.trim().toLowerCase() ?? "";
  const harness =
    harnessLabel &&
    normalizedHarness !== normalizedTitle &&
    normalizedTitle !== normalizedKind
      ? harnessLabel
      : null;
  const rowExperimental = !agent.plain && !hideRowExperimental && Boolean(badgeSpec?.experimental);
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
    ...(rowExperimental ? [{ slot: "experimental" as const, line2Text: EXPERIMENTAL_TAG }] : []),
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
  const line1Experimental = line1Slots.has("experimental");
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
  const cornerDot: { tone: "accent" | "success" | "warning"; testID?: string } | null = agent.plain
    ? null
    : finishedUnseen
      ? { tone: "success", testID: "mux-unseen-dot" }
      : agent.status === "blocked"
        ? { tone: "warning" }
        : agent.status === "working"
          ? { tone: "accent" }
          : agent.inputMode === "degraded" || agent.inputMode === "readonly" || agent.inputReady === false
            ? { tone: "warning" }
            : null;
  const cornerDotStyle = cornerDot
    ? cornerDot.tone === "success"
      ? styles.cornerDotSuccess
      : cornerDot.tone === "warning"
        ? styles.cornerDotWarning
        : styles.cornerDotAccent
    : null;
  const leading = (
    <View style={styles.leadingBadgeWrap} accessibilityElementsHidden importantForAccessibility="no">
      {agent.plain ? (
        <View style={styles.harnessBadge}>
          <Icon name="Terminal" size={14} color={theme.colors.foregroundMuted} />
        </View>
      ) : (
        <HarnessBadge agent={agent} styles={styles} theme={theme} />
      )}
      {cornerDot ? (
        <View
          style={[styles.cornerDot, cornerDotStyle]}
          testID={cornerDot.testID}
          accessibilityElementsHidden
          importantForAccessibility="no"
        />
      ) : null}
    </View>
  );
  const titleRow = (
    <View style={styles.paneTitleRow}>
      <Text style={styles.paneTitle} numberOfLines={1}>{title}</Text>
      {line1Harness ? <Text style={styles.paneHarness} numberOfLines={1}>{line1Harness}</Text> : null}
      {line1Experimental ? <Badge label={EXPERIMENTAL_TAG} size="xs" styles={styles} style={styles.paneMetaBadge} /> : null}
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
      <View
        style={[
          styles.paneRow,
          !pressDisabled && (rowHovered || rowFocused) && styles.surfaceHovered,
          !pressDisabled && rowFocused && styles.focusedInset,
          !pressDisabled && rowPressed && styles.pressed,
        ]}
        onPointerEnter={handleRowPointerEnter}
        onPointerLeave={handleRowPointerLeave}
      >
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
          onFocusChange={handleRowFocusChange}
          onPressChange={handleRowPressChange}
          leading={leading}
          titleRow={titleRow}
          summaryRow={summaryRow}
          theme={theme}
          styles={styles}
        />
        {inline.some(Boolean) ? <View style={styles.row}>{inline}</View> : null}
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
