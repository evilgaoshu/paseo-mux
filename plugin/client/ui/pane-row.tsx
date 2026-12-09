import { memo } from "react";
import { Pressable, Text, View } from "react-native";
import { usePaseo } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { agentLabel, errorMessage, harnessBadgeSpec, isFinishedUnseen, remoteHostOf, isLocalPiAgent, plainRowTitle, primaryRowAction, rowActions, statusLabel } from "../helpers.js";
import { agentPlace } from "../../shared/labels.js";
import type { FlatAgent } from "../view.js";
import { useOpenAgent, useOpenTerminal } from "./hooks.js";
import { Badge, Button, ErrorText, HarnessBadge, IconButton, RowButton, StatusGlyph } from "./primitives.js";
import { toneColor, type Navigation, type Styles, type Theme } from "./styles.js";

/**
 * One backend pane. Tapping it does the obvious thing (an agent: open its chat, attaching one if needed; a terminal: open
 * it), and "⋯" opens the pane's sheet with everything else. The open actions also sit in the row as small buttons: wide
 * rows show each available one (the tap's own tinted in accent), compact rows only the one the tap doesn't do, so the
 * row stays one line. Memoised on plain strings: the screen's clock re-renders every row, and only one whose text changed
 * repaints.
 */
export const PaneRow = memo(function PaneRow({ item, place, pin, times, alert, speech, first, showRowHost = false, canEnablePiInput = false, compact, theme, styles, navigation, onChanged, onMore }: {
  item: FlatAgent;
  place: string;
  pin: string;
  times: string;
  alert: boolean;
  speech: string;
  first: boolean;
  showRowHost?: boolean;
  canEnablePiInput?: boolean;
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
  const { link, open } = useOpenAgent(navigation, onChanged);
  const terminal = useOpenTerminal(navigation);
  const linkError = link.error ? `Couldn't open a chat: ${errorMessage(link.error)}` : null;
  const actions = rowActions(agent, { canNavigate: Boolean(navigation) });
  const primary = primaryRowAction(actions);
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
  const busy = link.isPending || terminal.isPending || importInstead.isPending;
  const press = () => {
    if (busy) return;
    if (primary === "openAgent") open(agent, label);
    else if (primary === "openTerminal") terminal.mutate({ agent, label, workspaceId: item.workspace.id });
  };
  const remoteMachine = remoteHostOf(agent.terminalId);
  const showEnableInput = canEnablePiInput && (agent.inputMode === "degraded" || agent.inputReady === false) && isLocalPiAgent(agent);
  const enableInputButton = showEnableInput ? (
    <RowButton
      key="enable-input"
      label={compact ? "Input" : "Enable input"}
      accessibilityLabel={`Enable input for ${label}`}
      warn
      disabled={busy}
      onPress={() => onMore(item)}
      styles={styles}
    />
  ) : null;
  const chatButton = actions.openAgent ? (
    <RowButton
      key="chat"
      label={link.isPending ? "Opening…" : compact ? "Chat" : actions.openAgent === "bind" ? "Attach chat" : "Open chat"}
      accessibilityLabel={`${actions.openAgent === "bind" ? "Attach a chat to" : "Open chat for"} ${label}`}
      on={primary === "openAgent"}
      disabled={busy}
      onPress={() => open(agent, label)}
      styles={styles}
    />
  ) : null;
  const terminalButton = actions.openTerminal ? (
    <RowButton
      key="terminal"
      label={terminal.isPending ? "Opening…" : compact ? "Terminal" : "Open terminal"}
      accessibilityLabel={`Open ${label} in a terminal`}
      on={primary === "openTerminal"}
      disabled={busy}
      onPress={() => terminal.mutate({ agent, label, workspaceId: item.workspace.id })}
      styles={styles}
    />
  ) : null;
  const inline = compact
    ? [enableInputButton, primary === "openAgent" ? null : chatButton, primary === "openTerminal" ? null : terminalButton]
    : [enableInputButton, chatButton, terminalButton];

  const plainTitle = agent.plain ? plainRowTitle(agent, label) : null;
  const title = plainTitle ? plainTitle.name ?? plainTitle.state : label;
  // The icon alone doesn't say which harness runs the row; name it too, unless the title already does.
  const harnessLabel = harnessBadgeSpec(agent)?.label ?? null;
  const harness = harnessLabel && harnessLabel.trim().toLowerCase() !== title.trim().toLowerCase() ? harnessLabel : null;
  // Compact rows already lead with the status word (see rowTexts); wide rows add it here.
  const finishedUnseen = isFinishedUnseen(agent);
  const head = agent.plain ? (plainTitle?.name ? plainTitle.state : null) : finishedUnseen ? "Finished" : statusLabel(agent.status);
  const line2Lead = [compact ? null : head, place].filter(Boolean).join(" · ");
  const line2Pin = pin || null;
  const pending = link.isPending ? "Opening chat…" : terminal.isPending ? "Opening terminal…" : null;
  const line2Tail = pending ?? (times || null);
  const hasLine2 = Boolean(line2Lead || line2Pin || line2Tail);
  const pressDisabled = !primary || busy;
  const actionHint = primary === "openAgent" ? (agent.paseoAgentId ? "Opens its chat" : "Attaches a chat") : primary === "openTerminal" ? "Opens the terminal" : undefined;

  return (
    <View style={first ? undefined : styles.paneRowDivider}>
      <View style={styles.paneRow}>
        <Pressable
          accessibilityRole={primary ? "button" : "text"}
          accessibilityState={primary ? { busy, disabled: busy } : undefined}
          accessibilityLabel={remoteMachine ? `${speech}, on ${remoteMachine}` : speech}
          accessibilityHint={actionHint}
          disabled={pressDisabled}
          onPress={press}
          style={({ pressed }) => [styles.row, styles.grow, { gap: 10 }, pressed && !pressDisabled && styles.pressed]}
        >
          <StatusGlyph status={agent.status} plain={agent.plain} styles={styles} theme={theme} />
          <HarnessBadge agent={agent} styles={styles} theme={theme} />
          <View style={styles.paneMain}>
            <View style={styles.row}>
              {finishedUnseen ? (
                <View style={styles.unseenDot} testID="mux-unseen-dot" accessibilityElementsHidden importantForAccessibility="no" />
              ) : null}
              <Text style={[styles.strong, { flexShrink: 1 }]} numberOfLines={1}>{title}</Text>
              {harness ? <Text style={styles.small} numberOfLines={1}>{harness}</Text> : null}
              {showRowHost && remoteMachine ? <Badge label={remoteMachine} tone="accent" size="xs" styles={styles} /> : null}
            </View>
            {hasLine2 ? (
              <View style={styles.paneMeta}>
                {line2Lead ? (
                  <Text style={[styles.muted, styles.paneMetaLead]} numberOfLines={1}>
                    {line2Lead}
                  </Text>
                ) : null}
                {line2Pin ? (
                  <>
                    {line2Lead ? <Text style={[styles.muted, styles.paneMetaTail]} numberOfLines={1}>{" · "}</Text> : null}
                    <Text style={[styles.muted, styles.paneMetaPin]} numberOfLines={1}>
                      {line2Pin}
                    </Text>
                  </>
                ) : null}
                {line2Tail ? (
                  <>
                    {line2Lead || line2Pin ? <Text style={[styles.muted, styles.paneMetaTail]} numberOfLines={1}>{" · "}</Text> : null}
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
        {inline.some(Boolean) ? <View style={styles.row}>{inline}</View> : null}
        <IconButton glyph="⋯" label={`More for ${label}`} onPress={() => onMore(item)} styles={styles} />
      </View>
      {linkError || terminal.error || importInstead.error ? (
        <View style={styles.rowNote}>
          {linkError ? <ErrorText error={linkError} styles={styles} /> : null}
          {link.error && agent.cwd && navigation ? (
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
