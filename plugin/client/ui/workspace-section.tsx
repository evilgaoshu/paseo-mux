import { memo, useCallback } from "react";
import { Pressable, Text, View } from "react-native";
import type { BackendKind } from "../../shared/rpc.js";
import { backendLabel, backendOf, PASEO_MUX_INSTALL_COMMAND, workspaceText } from "../helpers.js";
import { LOCAL_HOST, type FlatAgent, type PaneSection } from "../view.js";
import { useCopyText, type RemoteHostsState } from "./hooks.js";
import { PaneRow } from "./pane-row.js";
import { BackendIcon, Badge, HostBadge, IconButton, RowButton } from "./primitives.js";
import type { Navigation, Styles, Theme } from "./styles.js";

function remoteWorkspaceFootnote(
  remoteMachines: readonly string[],
  isRemote: boolean,
  backend: BackendKind | null,
  remoteHosts: RemoteHostsState | null | undefined,
): { readonly text: string; readonly showCopySetup: boolean } | null {
  if (remoteMachines.length === 0) return null;
  if ((backend !== "herdr-core" && backend !== "rex") || !remoteHosts?.supported) {
    const machines = remoteMachines.join(", ");
    return {
      text: isRemote
        ? `Remote host · set up Paseo on ${machines} to attach chats`
        : `Panes on ${machines} are remote · set up Paseo there to attach chats`,
      showCopySetup: true,
    };
  }

  const pending = remoteMachines.filter((machine) => {
    const kind = remoteHosts.byMachine.get(machine)?.kind;
    return kind !== "ready" && kind !== "loading";
  });
  if (pending.length === 0) return null;

  const statuses = pending.map((machine) => ({ machine, status: remoteHosts.byMachine.get(machine) }));
  const showCopySetup = statuses.some(({ status }) => {
    const kind = status?.kind;
    return kind === undefined || kind === "unmatched" || kind === "missing-plugin";
  });
  const kinds = new Set(statuses.map(({ status }) => status?.kind ?? "unmatched"));
  const names = pending.join(", ");
  // Several machines can resolve to one Paseo host: name each host once.
  const hostLabels = [
    ...new Set(statuses.map(({ machine, status }) => (status && "hostLabel" in status ? status.hostLabel : machine))),
  ];
  const labels = hostLabels.join(", ");

  if (kinds.size === 1) {
    const [onlyKind] = kinds;
    switch (onlyKind) {
      case "offline": {
        const verb = hostLabels.length === 1 ? "is" : "are";
        return {
          text: isRemote
            ? `Remote host · ${labels} ${verb} offline in Paseo`
            : `Panes on ${names} are remote · ${labels} ${verb} offline in Paseo`,
          showCopySetup: false,
        };
      }
      case "ambiguous":
        return {
          text: isRemote
            ? `Remote host · multiple Paseo hosts match ${names}`
            : `Panes on ${names} are remote · multiple Paseo hosts match ${names}`,
          showCopySetup: false,
        };
      case "query-error":
        return {
          text: isRemote
            ? `Remote host · couldn't load chats from ${labels}`
            : `Panes on ${names} are remote · couldn't load chats from ${labels}`,
          showCopySetup: false,
        };
      case "no-backend":
        return {
          text: isRemote
            ? `Remote host · paseo-mux on ${labels} has no terminal backend available`
            : `Panes on ${names} are remote · paseo-mux on ${labels} has no terminal backend available`,
          showCopySetup: false,
        };
      case "missing-plugin":
        return {
          text: isRemote
            ? `Remote host · install paseo-mux on ${names} to attach chats`
            : `Panes on ${names} are remote · install paseo-mux there to attach chats`,
          showCopySetup: true,
        };
      case "unmatched":
        return {
          text: isRemote
            ? `Remote host · set up Paseo on ${names} to attach chats`
            : `Panes on ${names} are remote · set up Paseo there to attach chats`,
          showCopySetup: true,
        };
    }
  }

  const parts = statuses.map(({ machine, status }) => {
    switch (status?.kind) {
      case "offline":
        return `${status.hostLabel} (offline)`;
      case "ambiguous":
        return `${machine} (multiple hosts match)`;
      case "query-error":
        return `${status.hostLabel} (couldn't load chats)`;
      case "no-backend":
        return `${status.hostLabel} (no terminal backend)`;
      case "missing-plugin":
        return `${machine} (install paseo-mux)`;
      default:
        return `${machine} (set up Paseo)`;
    }
  });
  return {
    text: `${isRemote ? "Remote hosts" : "Remote panes"} · ${parts.join(", ")}`,
    showCopySetup,
  };
}

/**
 * One backend workspace: its host badge (when multiple hosts or remote), name, backend tag, its panes as rows, and "+"
 * to start something new in it. A workspace with panes on another machine says so in its header and footer.
 */
export const WorkspaceSection = memo(function WorkspaceSection({ section, skewMs, multiHost, canEnablePiInput = false, remoteHosts, compact, theme, styles, navigation, onChanged, onMore, onClosePane, onNew, onShowTerminals }: {
  section: PaneSection;
  skewMs: number;
  multiHost: boolean;
  canEnablePiInput?: boolean;
  remoteHosts?: RemoteHostsState | null;
  compact: boolean;
  theme: Theme;
  styles: Styles;
  navigation: Navigation;
  onChanged(): void;
  onMore(item: FlatAgent): void;
  onClosePane?(item: FlatAgent): void;
  onNew(workspaceId: string): void;
  onShowTerminals(): void;
}) {
  const copyText = useCopyText();
  const { workspace, items, hiddenTerminals, remoteMachines, hosts } = section;
  const name = workspaceText(workspace);
  const backend = backendOf({ backend: workspace.backend, workspaceId: workspace.id });
  // A workspace with a local pane is badged local, naming its remote machines too: "local, homelab".
  const isRemote = !hosts.includes(LOCAL_HOST);
  const footnote = remoteWorkspaceFootnote(remoteMachines, isRemote, backend, remoteHosts);
  const showHost = remoteMachines.length > 0 || multiHost;
  const terminals = `${hiddenTerminals} ${hiddenTerminals === 1 ? "terminal" : "terminals"}`;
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
          <Text style={[styles.h2, { flexShrink: 1, minWidth: 0 }]} numberOfLines={1} accessibilityRole="header">{name}</Text>
          {backend ? (
            <Badge
              label={backendLabel(backend)}
              size="xs"
              icon={<BackendIcon backend={backend} color={theme.colors.foregroundMuted} size={11} />}
              styles={styles}
              style={{ flexShrink: 0 }}
            />
          ) : null}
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
        {items.map((item, index) => (
          <PaneRow
            key={item.agent.terminalId}
            item={item}
            skewMs={skewMs}
            first={index === 0}
            showRowHost={hosts.length > 1}
            canEnablePiInput={canEnablePiInput}
            remoteHosts={remoteHosts}
            compact={compact}
            theme={theme}
            styles={styles}
            navigation={navigation}
            onChanged={onChanged}
            onMore={onMore}
            onClosePane={onClosePane}
          />
        ))}
        {hiddenTerminals > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Show ${terminals}`}
            onPress={onShowTerminals}
            style={({ pressed }) => [
              styles.footnoteButton,
              items.length === 0 && { borderTopWidth: 0 },
              pressed && styles.pressed,
            ]}
          >
            <Text style={styles.small}>{`+ ${terminals} without an agent · Show`}</Text>
          </Pressable>
        ) : null}
        {footnote ? (
          <View style={[styles.footnote, styles.wrap, items.length > 0 || hiddenTerminals > 0 ? null : { borderTopWidth: 0 }]}>
            <Text style={[styles.small, styles.grow]}>{footnote.text}</Text>
            {footnote.showCopySetup ? (
              <RowButton label="Copy setup command" accessibilityLabel="Copy the Paseo setup command" onPress={handleCopySetup} styles={styles} />
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );
});
