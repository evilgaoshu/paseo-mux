import { useCallback } from "react";
import { Pressable, Text, View } from "react-native";
import { copyText, useToast } from "@getpaseo/plugin/client/react-native";
import { agentLabel, backendLabel, backendOf, herdrCoreMachine, PASEO_MUX_INSTALL_COMMAND, workspaceText } from "../helpers.js";
import { rowTexts } from "../row.js";
import type { FlatAgent, PaneSection } from "../view.js";
import { PaneRow } from "./pane-row.js";
import { Button, IconButton } from "./primitives.js";
import type { Navigation, Styles, Theme } from "./styles.js";

/** One backend workspace: its name and folder, its panes as rows, and "+" to start something new in it. */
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
  const toast = useToast();
  const { workspace, items, hiddenTerminals } = section;
  const name = workspaceText(workspace);
  const backend = multiBackend ? backendOf({ workspaceId: workspace.id }) : null;
  const remoteMachines = [...new Set(items.map((item) => herdrCoreMachine(item.agent.terminalId)).filter((m): m is string => Boolean(m)))];
  const terminals = `${hiddenTerminals} ${hiddenTerminals === 1 ? "terminal" : "terminals"}`;
  const copyInstall = useCallback(async () => {
    try {
      await copyText(PASEO_MUX_INSTALL_COMMAND);
      toast.show("Copied install command", { variant: "success" });
    } catch {
      toast.error("Couldn't copy. Select the text instead.");
    }
  }, [toast]);
  return (
    <View style={styles.section}>
      <View style={styles.sectionHeader}>
        <View style={[styles.grow, styles.stackTight]}>
          <View style={styles.row}>
            <Text style={[styles.h2, { flexShrink: 1 }]} numberOfLines={1} accessibilityRole="header">{name}</Text>
            {backend ? <Text style={styles.badge}>{backendLabel(backend)}</Text> : null}
            {remoteMachines.length > 0 ? <Text style={styles.remoteBadge}>{`remote: ${remoteMachines.join(", ")}`}</Text> : null}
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
        {remoteMachines.length > 0 ? (
          <View style={[items.length > 0 ? styles.footnote : [styles.footnote, { borderTopWidth: 0 }], styles.wrap]}>
            <Text style={[styles.small, styles.grow]}>
              {`Remote (${remoteMachines.join(", ")}): Open chat needs Paseo daemon + paseo-mux on that host.`}
            </Text>
            <Button label="Copy install command" onPress={copyInstall} styles={styles} />
          </View>
        ) : null}
        {hiddenTerminals > 0 ? (
          <Pressable accessibilityRole="button" accessibilityLabel={`Show ${terminals}`} onPress={onShowTerminals} style={items.length > 0 || remoteMachines.length > 0 ? styles.footnote : [styles.footnote, { borderTopWidth: 0, paddingTop: 0 }]}>
            <Text style={styles.small}>{`+ ${terminals} without an agent · Show`}</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}
