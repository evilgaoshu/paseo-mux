import { memo, useCallback, useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import { agentLabel, backendLabel, backendOf, PASEO_MUX_INSTALL_COMMAND, workspaceText } from "../helpers.js";
import { rowTexts } from "../row.js";
import { LOCAL_HOST, type FlatAgent, type PaneSection } from "../view.js";
import { useCopyText } from "./hooks.js";
import { PaneRow } from "./pane-row.js";
import { Badge, HostBadge, IconButton, RowButton } from "./primitives.js";
import type { Navigation, Styles, Theme } from "./styles.js";

/**
 * One backend workspace: its host badge (when multiple hosts or remote), name, backend tag, its panes as rows, and "+"
 * to start something new in it. A workspace with panes on another machine says so in its header and footer.
 */
export const WorkspaceSection = memo(function WorkspaceSection({ section, nowMs, multiHost, canEnablePiInput = false, compact, theme, styles, navigation, onChanged, onMore, onNew, onShowTerminals }: {
  section: PaneSection;
  nowMs: number;
  multiHost: boolean;
  canEnablePiInput?: boolean;
  compact: boolean;
  theme: Theme;
  styles: Styles;
  navigation: Navigation;
  onChanged(): void;
  onMore(item: FlatAgent): void;
  onNew(workspaceId: string): void;
  onShowTerminals(): void;
}) {
  const copyText = useCopyText();
  const { workspace, items, hiddenTerminals, remoteMachines, hosts } = section;
  const name = workspaceText(workspace);
  const backend = backendOf({ backend: workspace.backend, workspaceId: workspace.id });
  // A workspace with a local pane is badged local, naming its remote machines too: "local, homelab".
  const isRemote = !hosts.includes(LOCAL_HOST);
  const machines = remoteMachines.join(", ");
  const showHost = remoteMachines.length > 0 || multiHost;
  const terminals = `${hiddenTerminals} ${hiddenTerminals === 1 ? "terminal" : "terminals"}`;
  const rows = useMemo(
    () => items.map((item) => ({ item, texts: rowTexts(item, agentLabel(item.agent), nowMs, { compact, grouped: true }) })),
    [items, nowMs, compact],
  );
  const handleNew = useCallback(() => onNew(workspace.id), [onNew, workspace.id]);
  const handleCopySetup = useCallback(() => copyText(PASEO_MUX_INSTALL_COMMAND), [copyText]);
  return (
    <View style={styles.section}>
      <View style={styles.sectionHeader}>
        <View style={styles.headerTitleRow}>
          {showHost ? (
            <>
              <HostBadge host={hosts.join(", ")} remote={isRemote} styles={styles} theme={theme} />
              <Text style={styles.hostSlash}>/</Text>
            </>
          ) : null}
          <Text style={[styles.h2, { flexShrink: 1 }]} numberOfLines={1} accessibilityRole="header">{name}</Text>
          {backend ? <Badge label={backendLabel(backend)} size="xs" styles={styles} /> : null}
        </View>
        {navigation ? <IconButton glyph="+" label={`New in ${name}`} onPress={handleNew} styles={styles} /> : null}
      </View>
      <View style={styles.card}>
        {items.length === 0 ? (
          <View style={[styles.footnote, styles.row, { borderTopWidth: 0 }]}>
            <Text style={[styles.muted, styles.grow]}>No agents running here.</Text>
            {navigation ? <RowButton label="Open terminal" accessibilityLabel={`Open a terminal in ${name}`} onPress={handleNew} styles={styles} /> : null}
          </View>
        ) : null}
        {rows.map(({ item, texts }, index) => (
          <PaneRow
            key={item.agent.terminalId}
            item={item}
            place={texts.place}
            pin={texts.pin}
            times={texts.times}
            alert={texts.alert}
            speech={texts.speech}
            first={index === 0}
            showRowHost={hosts.length > 1}
            canEnablePiInput={canEnablePiInput}
            compact={compact}
            theme={theme}
            styles={styles}
            navigation={navigation}
            onChanged={onChanged}
            onMore={onMore}
          />
        ))}
        {hiddenTerminals > 0 ? (
          <Pressable accessibilityRole="button" accessibilityLabel={`Show ${terminals}`} onPress={onShowTerminals} style={items.length > 0 ? styles.footnote : [styles.footnote, { borderTopWidth: 0, paddingTop: 0 }]}>
            <Text style={styles.small}>{`+ ${terminals} without an agent · Show`}</Text>
          </Pressable>
        ) : null}
        {machines ? (
          <View style={[styles.footnote, styles.wrap, items.length > 0 || hiddenTerminals > 0 ? null : { borderTopWidth: 0 }]}>
            <Text style={[styles.small, styles.grow]}>
              {isRemote ? `Remote host · set up Paseo on ${machines} to attach chats` : `Panes on ${machines} are remote · set up Paseo there to attach chats`}
            </Text>
            <RowButton label="Copy setup command" accessibilityLabel="Copy the Paseo setup command" onPress={handleCopySetup} styles={styles} />
          </View>
        ) : null}
      </View>
    </View>
  );
});
