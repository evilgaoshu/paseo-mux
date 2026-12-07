import { Pressable, Text, View } from "react-native";
import { agentLabel, backendLabel, backendOf, PASEO_MUX_INSTALL_COMMAND, workspaceText } from "../helpers.js";
import { rowTexts } from "../row.js";
import type { FlatAgent, PaneSection } from "../view.js";
import { useCopyText } from "./hooks.js";
import { PaneRow } from "./pane-row.js";
import { IconButton, RowButton } from "./primitives.js";
import type { Navigation, Styles, Theme } from "./styles.js";

/**
 * One backend workspace: its name and folder, its panes as rows, and "+" to start something new in it. A workspace with
 * panes on another machine says so in its header, and a footnote says what that means here.
 */
export function WorkspaceSection({ section, nowMs, multiBackend, compact, theme, styles, navigation, onChanged, onMore, onNew, onShowTerminals }: {
  section: PaneSection;
  nowMs: number;
  multiBackend: boolean;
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
  const { workspace, items, hiddenTerminals, remoteMachines } = section;
  const name = workspaceText(workspace);
  const backend = multiBackend ? backendOf({ workspaceId: workspace.id }) : null;
  const terminals = `${hiddenTerminals} ${hiddenTerminals === 1 ? "terminal" : "terminals"}`;
  const machines = remoteMachines.join(", ");
  return (
    <View style={styles.section}>
      <View style={styles.sectionHeader}>
        <View style={[styles.grow, styles.stackTight]}>
          <View style={styles.row}>
            <Text style={[styles.h2, { flexShrink: 1 }]} numberOfLines={1} accessibilityRole="header">{name}</Text>
            {backend ? <Text style={styles.badge}>{backendLabel(backend)}</Text> : null}
            {machines ? <Text style={styles.remoteBadge} numberOfLines={1}>{`on ${machines}`}</Text> : null}
          </View>
          {workspace.cwd ? <Text style={styles.small} numberOfLines={1}>{workspace.cwd}</Text> : null}
        </View>
        {navigation ? <IconButton glyph="+" label={`New in ${name}`} onPress={() => onNew(workspace.id)} styles={styles} /> : null}
      </View>
      <View style={styles.card}>
        {items.length === 0 ? (
          <View style={[styles.footnote, { borderTopWidth: 0 }]}>
            <Text style={styles.muted}>No agents running here.</Text>
          </View>
        ) : null}
        {items.map((item, index) => {
          const texts = rowTexts(item, agentLabel(item.agent), nowMs, { compact, grouped: true });
          return (
            <PaneRow
              key={item.agent.terminalId}
              item={item}
              place={texts.place}
              pin={texts.pin}
              times={texts.times}
              alert={texts.alert}
              speech={texts.speech}
              first={index === 0}
              compact={compact}
              theme={theme}
              styles={styles}
              navigation={navigation}
              onChanged={onChanged}
              onMore={onMore}
            />
          );
        })}
        {hiddenTerminals > 0 ? (
          <Pressable accessibilityRole="button" accessibilityLabel={`Show ${terminals}`} onPress={onShowTerminals} style={items.length > 0 ? styles.footnote : [styles.footnote, { borderTopWidth: 0, paddingTop: 0 }]}>
            <Text style={styles.small}>{`+ ${terminals} without an agent · Show`}</Text>
          </Pressable>
        ) : null}
        {machines ? (
          <View style={[styles.footnote, styles.wrap, items.length > 0 || hiddenTerminals > 0 ? null : { borderTopWidth: 0 }]}>
            <Text style={[styles.small, styles.grow]}>
              {`Panes on ${machines} open as terminals here. To attach chats to them, set up Paseo on ${remoteMachines.length === 1 ? "that machine and connect to it" : "those machines and connect to them"} directly.`}
            </Text>
            <RowButton label="Copy setup command" accessibilityLabel="Copy the Paseo setup command" onPress={() => copyText(PASEO_MUX_INSTALL_COMMAND)} styles={styles} />
          </View>
        ) : null}
      </View>
    </View>
  );
}
