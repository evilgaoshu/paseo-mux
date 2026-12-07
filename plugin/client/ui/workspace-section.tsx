import { Text, View } from "react-native";
import { agentLabel, backendLabel, backendOf, PASEO_MUX_INSTALL_COMMAND, workspaceText } from "../helpers.js";
import { rowTexts } from "../row.js";
import { LOCAL_HOST, type FlatAgent, type PaneSection } from "../view.js";
import { useCopyText } from "./hooks.js";
import { PaneRow } from "./pane-row.js";
import { HostBadge, IconButton, RowButton } from "./primitives.js";
import type { Navigation, Styles, Theme } from "./styles.js";

/**
 * One backend workspace: its host badge (when multiple hosts or remote), name, backend tag, its panes as rows, and "+"
 * to start something new in it. A workspace with panes on another machine says so in its header and footer.
 */
export function WorkspaceSection({ section, nowMs, multiHost, canEnablePiInput = false, compact, theme, styles, navigation, onChanged, onMore, onNew }: {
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
}) {
  const copyText = useCopyText();
  const { workspace, items, remoteMachines, hosts } = section;
  const name = workspaceText(workspace);
  const backend = backendOf({ workspaceId: workspace.id });
  const isRemote = remoteMachines.length > 0;
  const machines = remoteMachines.join(", ");
  const showHost = isRemote || multiHost;
  return (
    <View style={styles.section}>
      <View style={styles.sectionHeader}>
        <View style={styles.headerTitleRow}>
          {showHost ? (
            <>
              <HostBadge host={isRemote ? machines : LOCAL_HOST} remote={isRemote} styles={styles} theme={theme} />
              <Text style={styles.hostSlash}>/</Text>
            </>
          ) : null}
          <Text style={[styles.h2, { flexShrink: 1 }]} numberOfLines={1} accessibilityRole="header">{name}</Text>
          {backend ? <Text style={styles.badge}>{backendLabel(backend)}</Text> : null}
        </View>
        {navigation ? <IconButton glyph="+" label={`New in ${name}`} onPress={() => onNew(workspace.id)} styles={styles} /> : null}
      </View>
      <View style={styles.card}>
        {items.length === 0 ? (
          <View style={[styles.footnote, styles.row, { borderTopWidth: 0 }]}>
            <Text style={[styles.muted, styles.grow]}>No agents running here.</Text>
            {navigation ? <RowButton label="Open terminal" accessibilityLabel={`Open a terminal in ${name}`} onPress={() => onNew(workspace.id)} styles={styles} /> : null}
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
              showRowHost={hosts.length > 1}
              canEnablePiInput={canEnablePiInput}
              compact={compact}
              theme={theme}
              styles={styles}
              navigation={navigation}
              onChanged={onChanged}
              onMore={onMore}
            />
          );
        })}
        {machines ? (
          <View style={[styles.footnote, styles.wrap, items.length > 0 ? null : { borderTopWidth: 0 }]}>
            <Text style={[styles.small, styles.grow]}>
              {`Remote host · set up Paseo on ${machines} to attach chats`}
            </Text>
            <RowButton label="Copy setup command" accessibilityLabel="Copy the Paseo setup command" onPress={() => copyText(PASEO_MUX_INSTALL_COMMAND)} styles={styles} />
          </View>
        ) : null}
      </View>
    </View>
  );
}
