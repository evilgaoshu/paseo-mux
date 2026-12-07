import { memo, useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import { usePaseo } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/react-native";
import { useMutation } from "@tanstack/react-query";
import { agentLabel, errorMessage, herdrCoreMachine, plainRowTitle, primaryRowAction, rowActions, statusLabel } from "../helpers.js";
import { agentPlace } from "../../shared/labels.js";
import type { FlatAgent } from "../view.js";
import { useOpenAgent, useOpenTerminal } from "./hooks.js";
import { Button, ErrorText, IconButton, StatusGlyph } from "./primitives.js";
import type { Navigation, Styles, Theme } from "./styles.js";

/**
 * One backend pane. Tapping it does the obvious thing (an agent: open its chat, attaching one if needed; a terminal: open
 * it), and "⋯" opens the pane's sheet with everything else. Memoised on plain strings: the screen's clock re-renders every
 * row, and only one whose text changed repaints.
 */
export const PaneRow = memo(function PaneRow({ item, place, pin, times, alert, speech, first, compact, theme, styles, navigation, onChanged, onMore }: {
  item: FlatAgent;
  place: string;
  pin: string;
  times: string;
  alert: boolean;
  speech: string;
  first: boolean;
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
  const remoteMachine = herdrCoreMachine(agent.terminalId);
  const showOpenChat = !agent.plain;
  const openChatLabel = link.isPending ? "Opening…" : actions.openAgent === "bind" ? "Attach chat" : "Open chat";
  const openTerminalLabel = terminal.isPending ? "Opening…" : "Open terminal";
  const actionButtons = (
    <>
      {showOpenChat ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={remoteMachine ? `Open chat unavailable on ${remoteMachine}` : openChatLabel}
          accessibilityState={{ disabled: busy || !actions.openAgent }}
          disabled={busy || !actions.openAgent}
          onPress={() => open(agent, label)}
          style={busy || !actions.openAgent ? [styles.rowButton, styles.disabled] : styles.rowButton}
        >
          <Text style={styles.rowButtonText} numberOfLines={1}>{openChatLabel}</Text>
        </Pressable>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={openTerminalLabel}
        accessibilityState={{ disabled: busy || !actions.openTerminal }}
        disabled={busy || !actions.openTerminal}
        onPress={() => terminal.mutate({ agent, label, workspaceId: item.workspace.id })}
        style={busy || !actions.openTerminal ? [styles.rowButton, styles.disabled] : styles.rowButton}
      >
        <Text style={styles.rowButtonText} numberOfLines={1}>{openTerminalLabel}</Text>
      </Pressable>
    </>
  );

  const plainTitle = agent.plain ? plainRowTitle(agent, label) : null;
  const title = plainTitle ? plainTitle.name ?? plainTitle.state : label;
  const harness = !agent.plain && agent.harness && agent.harness.trim().toLowerCase() !== title.trim().toLowerCase() ? agent.harness : null;
  // Compact rows already lead with the status word (see rowTexts); wide rows add it here.
  const head = agent.plain ? (plainTitle?.name ? plainTitle.state : null) : statusLabel(agent.status);
  const line2 = [compact ? null : head, place, pin || null].filter(Boolean).join(" · ");
  const timeStyle = useMemo(() => (alert ? [styles.meta, { color: theme.colors.statusWarning }] : styles.meta), [alert, styles, theme]);
  const pending = link.isPending ? "Opening chat…" : terminal.isPending ? "Opening terminal…" : null;
  const actionHint = primary === "openAgent" ? (agent.paseoAgentId ? "Opens its chat" : "Attaches a chat") : primary === "openTerminal" ? "Opens the terminal" : undefined;

  return (
    <View style={first ? undefined : styles.paneRowDivider}>
      <View style={styles.paneRow}>
        <Pressable
          accessibilityRole={primary ? "button" : "text"}
          accessibilityLabel={speech}
          accessibilityHint={actionHint}
          disabled={!primary || busy}
          onPress={press}
          style={[styles.row, styles.grow, { gap: 12 }]}
        >
          <StatusGlyph status={agent.status} plain={agent.plain} styles={styles} theme={theme} />
          <View style={styles.paneMain}>
            <View style={styles.row}>
              <Text style={[styles.strong, { flexShrink: 1 }]} numberOfLines={1}>{title}</Text>
              {harness ? <Text style={styles.small} numberOfLines={1}>{harness}</Text> : null}
              {remoteMachine ? <Text style={styles.remoteBadge} numberOfLines={1}>{`remote: ${remoteMachine}`}</Text> : null}
            </View>
            {line2 ? <Text style={styles.muted} numberOfLines={1}>{line2}</Text> : null}
            {compact && (pending || times) ? <Text style={pending ? styles.small : timeStyle} numberOfLines={1}>{pending ?? times}</Text> : null}
          </View>
          {!compact && (pending || times) ? <Text style={pending ? styles.meta : timeStyle} numberOfLines={1}>{pending ?? times}</Text> : null}
        </Pressable>
        {!compact ? <View style={styles.row}>{actionButtons}</View> : null}
        <IconButton glyph="⋯" label={`More for ${label}`} onPress={() => onMore(item)} styles={styles} />
      </View>
      {compact ? <View style={[styles.wrap, { paddingHorizontal: 12, paddingBottom: 10 }]}>{actionButtons}</View> : null}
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
