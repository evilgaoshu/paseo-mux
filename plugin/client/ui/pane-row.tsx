import { memo } from "react";
import { Pressable, Text, View } from "react-native";
import { usePaseo } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { agentLabel, agentSpeech, errorMessage, harnessBadgeSpec, remoteHostOf, isLocalPiAgent, plainRowTitle, primaryRowAction, rowActions, statusLabel } from "../helpers.js";
import { agentPlace } from "../../shared/labels.js";
import { rowTexts, rowTickIntervalMs } from "../row.js";
import { classifyCache } from "../time.js";
import type { FlatAgent } from "../view.js";
import { useOpenAgent, useOpenTerminal, useTick } from "./hooks.js";
import { Badge, Button, ErrorText, HarnessBadge, IconButton, RowButton, StatusGlyph } from "./primitives.js";
import { toneColor, type Navigation, type Styles, type Theme } from "./styles.js";

/**
 * Leaf clock for one visible pane row's metadata line (place, pinned pane name, and live time/cache fact).
 * Owns `useTick` for this row only, so ticks repaint only this leaf and never re-render `PaneRow`,
 * `WorkspaceSection`, or `MuxOverviewScreen`; static rows and off-screen/filtered rows schedule no timers.
 */
export const PaneRowMeta = memo(function PaneRowMeta({
  item,
  label,
  skewMs,
  compact,
  head,
  pending,
  theme,
  styles,
}: {
  item: FlatAgent;
  label: string;
  skewMs: number;
  compact: boolean;
  head: string | null;
  pending: string | null;
  theme: Theme;
  styles: Styles;
}) {
  const nowMs = Date.now() + skewMs;
  const intervalMs = pending ? null : rowTickIntervalMs(item.agent, nowMs, compact);
  useTick(intervalMs);
  const { place, pin, times, alert } = rowTexts(item, label, nowMs, { compact, grouped: true });
  const line2Lead = [compact ? null : head, place].filter(Boolean).join(" · ");
  const line2Pin = pin || null;
  const line2Tail = pending ?? (times || null);
  if (!line2Lead && !line2Pin && !line2Tail) return null;
  return (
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
  );
});

/**
 * One backend pane. Tapping it does the obvious thing (an agent: open its chat, attaching one if needed; a terminal: open
 * it), and "⋯" opens the pane's sheet with everything else. Wide rows also show inline action buttons; compact rows move
 * secondary buttons to the pane sheet so narrow screens keep room for the title. Live time/cache updates run inside the
 * memoised `PaneRowMeta` leaf so clock ticks do not re-render the row or its section.
 */
export const PaneRow = memo(function PaneRow({ item, skewMs, first, showRowHost = false, canEnablePiInput = false, compact, theme, styles, navigation, onChanged, onMore }: {
  item: FlatAgent;
  skewMs: number;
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
      label={link.isPending ? "Opening…" : actions.openAgent === "bind" ? "Attach chat" : "Open chat"}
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
  // The icon alone doesn't say which harness runs the row; name it too, unless the title already does.
  const harnessLabel = harnessBadgeSpec(agent)?.label ?? null;
  const harness = harnessLabel && harnessLabel.trim().toLowerCase() !== title.trim().toLowerCase() ? harnessLabel : null;
  // Compact rows already lead with the status word (see rowTexts); wide rows add it here.
  const head = agent.plain ? (plainTitle?.name ? plainTitle.state : null) : statusLabel(agent.status);
  const pending = link.isPending ? "Opening chat…" : terminal.isPending ? "Opening terminal…" : null;
  const speechNow = Math.floor((Date.now() + skewMs) / 60_000) * 60_000;
  const speech = agentSpeech(item, label, classifyCache(agent.cache, agent.status, speechNow), speechNow);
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
            <View style={styles.paneTitleRow}>
              <Text style={styles.paneTitle} numberOfLines={1}>{title}</Text>
              {harness ? <Text style={styles.paneHarness} numberOfLines={1}>{harness}</Text> : null}
              {showRowHost && remoteMachine ? <Badge label={remoteMachine} tone="accent" size="xs" styles={styles} style={styles.paneHostBadge} /> : null}
            </View>
            <PaneRowMeta
              item={item}
              label={label}
              skewMs={skewMs}
              compact={compact}
              head={head}
              pending={pending}
              theme={theme}
              styles={styles}
            />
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
