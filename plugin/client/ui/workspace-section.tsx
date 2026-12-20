import { memo, useCallback } from "react";
import { Pressable, Text, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import { EXPERIMENTAL_TAG } from "../../shared/experimental.js";
import { PASEO_MUX_INSTALL_COMMAND, type StatusTone } from "../helpers.js";
import { backendLabel, backendOf } from "../helpers-backend.js";
import { workspaceText } from "../helpers-place.js";
import { LOCAL_HOST, type FlatAgent, type StatusSectionBucket } from "../view.js";
import type { PaneSection, SectionNewTarget } from "../view-sections.js";
import { isFocusOutlineSuppressed, recordBlurEvent, recordFocusEvent } from "./focus-visible.js";
import { useCopyText, type RemoteHostsState } from "./hooks.js";
import { PaneRow } from "./pane-row.js";
import { AgentGroupBadge, BackendIcon, Badge, GroupByIcon, HostBadge, HostIcon, IconButton, RowButton, StatusSectionIcon } from "./primitives.js";
import { toneColor, type Navigation, type Styles, type Theme, type WebPressableState } from "./styles.js";

/**
 * The empty-section button opens the `+ New` sheet (agent or terminal; the sheet itself says "Open terminal" or "Create
 * pane" by backend capability), so it is labelled for what it does on every backend. Rex has no embedded terminal and
 * herdr-core/tmux do, which is why a bare "Terminal" label was wrong for the action on all three.
 */
export const EMPTY_SECTION_NEW_LABEL = "New…";

function statusBucketTone(bucket: StatusSectionBucket | null | undefined): StatusTone {
  switch (bucket) {
    case "blocked":
      return "warning";
    case "finished":
      return "success";
    case "working":
      return "accent";
    default:
      return "muted";
  }
}

function remoteWorkspaceFootnote(
  remoteMachines: readonly string[],
  isRemote: boolean,
  supportsRemoteHosts: boolean,
  remoteHosts: RemoteHostsState | null | undefined,
): { readonly text: string; readonly showCopySetup: boolean; readonly mapMachine: string | null } | null {
  if (remoteMachines.length === 0) return null;
  if (!supportsRemoteHosts || !remoteHosts?.supported) {
    const machines = remoteMachines.join(", ");
    return {
      text: isRemote
        ? `Remote host · set up Paseo on ${machines} to attach chats`
        : `Panes on ${machines} are remote · set up Paseo there to attach chats`,
      showCopySetup: true,
      mapMachine: null,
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
  const canMapHost = Boolean(
    remoteHosts.canEditAliases &&
    remoteHosts.setAlias &&
    (remoteHosts.availableHosts?.length ?? 0) > 0,
  );
  const mapMachine = canMapHost
    ? (statuses.find(({ status }) => {
        const kind = status?.kind;
        return kind === undefined || kind === "unmatched" || kind === "ambiguous";
      })?.machine ?? null)
    : null;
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
          mapMachine: null,
        };
      }
      case "ambiguous":
        return {
          text: isRemote
            ? `Remote host · multiple Paseo hosts match ${names}`
            : `Panes on ${names} are remote · multiple Paseo hosts match ${names}`,
          showCopySetup: false,
          mapMachine,
        };
      case "query-error":
        return {
          text: isRemote
            ? `Remote host · couldn't load chats from ${labels}`
            : `Panes on ${names} are remote · couldn't load chats from ${labels}`,
          showCopySetup: false,
          mapMachine: null,
        };
      case "no-backend":
        return {
          text: isRemote
            ? `Remote host · paseo-mux on ${labels} has no terminal backend available`
            : `Panes on ${names} are remote · paseo-mux on ${labels} has no terminal backend available`,
          showCopySetup: false,
          mapMachine: null,
        };
      case "missing-plugin":
        return {
          text: isRemote
            ? `Remote host · install paseo-mux on ${names} to attach chats`
            : `Panes on ${names} are remote · install paseo-mux there to attach chats`,
          showCopySetup: true,
          mapMachine: null,
        };
      case "unmatched":
        return {
          text: isRemote
            ? `Remote host · set up Paseo on ${names} to attach chats`
            : `Panes on ${names} are remote · set up Paseo there to attach chats`,
          showCopySetup: true,
          mapMachine,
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
    mapMachine,
  };
}

/**
 * One overview section: dynamically headed by the active grouping dimension (project name + host/backend summary,
 * host badge, harness icon + name, backend badge, or activity bucket label), its panes as rows with non-redundant
 * row badges, remote host footnote, and "+" when grouped by project.
 */
export const WorkspaceSection = memo(function WorkspaceSection({ section, skewMs, multiHost, multiBackend = false, canEnablePiInput = false, hideRemoteFootnote = false, collapsible = false, collapsed = false, onToggleCollapse, remoteHosts, compact, theme, styles, navigation, onChanged, onMore, onNew, onMapHost }: {
  section: PaneSection;
  skewMs: number;
  multiHost: boolean;
  multiBackend?: boolean;
  canEnablePiInput?: boolean;
  hideRemoteFootnote?: boolean;
  collapsible?: boolean;
  collapsed?: boolean;
  onToggleCollapse?(): void;
  remoteHosts?: RemoteHostsState | null;
  compact: boolean;
  theme: Theme;
  styles: Styles;
  navigation: Navigation;
  onChanged(): void;
  onMore(item: FlatAgent): void;
  onNew(workspaceId: string | null, target?: SectionNewTarget | null): void;
  onMapHost?(machine: string): void;
}) {
  const copyText = useCopyText();
  const { workspace, items, remoteMachines, hosts } = section;
  const groupBy = section.groupBy ?? "project";
  const title = section.title ?? workspaceText(workspace);
  const legacyBackend = backendOf({ backend: workspace.backend, workspaceId: workspace.id });
  const sectionBackends = section.backends ?? (legacyBackend ? [legacyBackend] : []);
  const supportsRemoteHosts = sectionBackends.some((backend) => backend === "herdr-core" || backend === "rex");
  // A section with a local pane is badged local, naming its remote machines too: "local, homelab".
  const isRemote = !hosts.includes(LOCAL_HOST);
  const footnote = hideRemoteFootnote ? null : remoteWorkspaceFootnote(remoteMachines, isRemote, supportsRemoteHosts, remoteHosts);
  const showProjectHost = groupBy === "project" && (remoteMachines.length > 0 || multiHost);
  const showNew = Boolean(navigation) && groupBy === "project";
  const targetWorkspaceId = "newWorkspaceId" in section ? (section.newWorkspaceId ?? null) : workspace.id;
  const sectionNewTarget: SectionNewTarget | null =
    "newTarget" in section
      ? (section.newTarget ?? null)
      : targetWorkspaceId
        ? { kind: "workspace", workspaceId: targetWorkspaceId }
        : null;
  const showRowProject = groupBy !== "project";
  const showRowHost =
    groupBy === "project"
      ? hosts.length > 1
      : groupBy !== "host" && (multiHost || hosts.length > 1 || remoteMachines.length > 0);
  const showRowBackend =
    groupBy === "project"
      ? sectionBackends.length > 1
      : groupBy !== "backend" && (multiBackend || sectionBackends.length > 1);
  const hideRowHarness = groupBy === "agent" || compact;
  const showAgentExperimental = groupBy === "agent" && Boolean(section.agentBadge?.experimental);
  const handleNew = useCallback(
    () => onNew(targetWorkspaceId, sectionNewTarget),
    [onNew, targetWorkspaceId, sectionNewTarget],
  );
  const handleCopySetup = useCallback(() => copyText(PASEO_MUX_INSTALL_COMMAND), [copyText]);
  const mapMachine = footnote?.mapMachine ?? null;
  const handleMapHost = useCallback(() => {
    if (mapMachine) onMapHost?.(mapMachine);
  }, [mapMachine, onMapHost]);

  const statusTone = statusBucketTone(section.statusBucket);
  const headerLeading =
    groupBy === "status" ? (
      <View accessibilityElementsHidden importantForAccessibility="no">
        {section.statusBucket ? (
          <StatusSectionIcon bucket={section.statusBucket} color={toneColor(theme, statusTone)} size={14} />
        ) : (
          <GroupByIcon groupBy="status" color={theme.colors.foregroundMuted} size={14} />
        )}
      </View>
    ) : groupBy === "host" ? (
      <View accessibilityElementsHidden importantForAccessibility="no">
        <HostIcon remote={isRemote} color={isRemote ? toneColor(theme, "accent") : theme.colors.foregroundMuted} size={14} />
      </View>
    ) : groupBy === "agent" ? (
      <View accessibilityElementsHidden importantForAccessibility="no">
        <AgentGroupBadge spec={section.agentBadge ?? null} styles={styles} theme={theme} />
      </View>
    ) : groupBy === "backend" ? (
      <View accessibilityElementsHidden importantForAccessibility="no">
        {section.backendKind ? (
          <BackendIcon backend={section.backendKind} color={theme.colors.foregroundMuted} size={14} />
        ) : (
          <GroupByIcon groupBy="backend" color={theme.colors.foregroundMuted} size={14} />
        )}
      </View>
    ) : groupBy === "activity" ? (
      <View accessibilityElementsHidden importantForAccessibility="no">
        <GroupByIcon groupBy="activity" color={theme.colors.foregroundMuted} size={14} />
      </View>
    ) : showProjectHost ? (
      <>
        <HostBadge host={hosts.join(", ")} remote={isRemote} styles={styles} theme={theme} />
        <Text style={styles.hostSlash}>/</Text>
      </>
    ) : null;

  const isCollapsible = Boolean(collapsible && onToggleCollapse);
  const isCollapsed = isCollapsible && collapsed;
  const itemNoun = section.statusBucket === "terminals"
    ? items.length === 1 ? "terminal" : "terminals"
    : items.length === 1 ? "agent" : "agents";
  const countLabel = `${items.length} ${itemNoun}`;
  const headerAccessibilityLabel =
    groupBy === "project"
      ? [
          showProjectHost ? `${hosts.join(", ")} / ${title}` : title,
          ...sectionBackends.map(backendLabel),
        ].join(", ")
      : groupBy === "status"
        ? `${title}, ${countLabel}`
        : showAgentExperimental
          ? `${title}, ${EXPERIMENTAL_TAG}`
          : title;

  const headerInner = (
    <>
      <View style={styles.headerTitleLead}>
        {headerLeading}
        <Text style={[styles.h2, styles.headerTitleText]} numberOfLines={1}>{title}</Text>
        {groupBy === "status" ? (
          <Badge label={String(items.length)} tone={statusTone} size="xs" styles={styles} />
        ) : showAgentExperimental ? (
          <Badge label={EXPERIMENTAL_TAG} size="xs" styles={styles} />
        ) : null}
      </View>
      {groupBy === "project" && sectionBackends.length > 0 ? (
        <View style={styles.headerBadges}>
          {sectionBackends.map((backend) => (
            <Badge
              key={backend}
              label={backendLabel(backend)}
              size="xs"
              icon={<BackendIcon backend={backend} color={theme.colors.foregroundMuted} size={11} />}
              styles={styles}
            />
          ))}
        </View>
      ) : null}
    </>
  );

  const headerTitle = isCollapsible ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={headerAccessibilityLabel}
      accessibilityHint={isCollapsed ? "Expands section" : "Collapses section"}
      accessibilityState={{ expanded: !isCollapsed }}
      aria-expanded={!isCollapsed}
      onPress={onToggleCollapse}
      onFocus={recordFocusEvent}
      onBlur={recordBlurEvent}
      style={({ pressed, hovered, focused }: WebPressableState) => [
        styles.sectionToggle,
        hovered && styles.surfaceHovered,
        focused && !isFocusOutlineSuppressed() && styles.focused,
        pressed && styles.pressed,
      ]}
    >
      <View style={styles.headerTitleRow}>{headerInner}</View>
      <View accessibilityElementsHidden importantForAccessibility="no">
        <Icon name={isCollapsed ? "ChevronRight" : "ChevronDown"} size={14} color={theme.colors.foregroundMuted} />
      </View>
    </Pressable>
  ) : (
    <View
      style={styles.headerTitleRow}
      accessible
      accessibilityRole="header"
      accessibilityLabel={headerAccessibilityLabel}
    >
      {headerInner}
    </View>
  );

  return (
    <View style={styles.section}>
      <View style={styles.sectionHeader}>
        {headerTitle}
        {showNew ? <IconButton icon="Plus" label={`New in ${title}`} onPress={handleNew} styles={styles} /> : null}
      </View>
      {isCollapsed ? null : (
        <View style={styles.card}>
          {items.length === 0 ? (
            <View style={[styles.footnote, styles.row, { borderTopWidth: 0 }]}>
              <Text style={[styles.muted, styles.grow]}>No agents running here.</Text>
              {showNew ? (
                <RowButton
                  icon={<Icon name="Plus" size={12} color={theme.colors.foregroundMuted} />}
                  label={EMPTY_SECTION_NEW_LABEL}
                  accessibilityLabel={`Open the New sheet for ${title}`}
                  onPress={handleNew}
                  styles={styles}
                />
              ) : null}
            </View>
          ) : null}
          {items.map((item, index) => (
            <PaneRow
              key={item.agent.terminalId}
              item={item}
              skewMs={skewMs}
              first={index === 0}
              showRowHost={showRowHost}
              showRowProject={showRowProject}
              showRowBackend={showRowBackend}
              hideRowHarness={hideRowHarness}
              hideRowExperimental={showAgentExperimental}
              canEnablePiInput={canEnablePiInput}
              remoteHosts={remoteHosts}
              compact={compact}
              theme={theme}
              styles={styles}
              navigation={navigation}
              onChanged={onChanged}
              onMore={onMore}
            />
          ))}
          {footnote ? (
            <View style={[styles.footnote, styles.wrap, items.length > 0 ? null : { borderTopWidth: 0 }]}>
              <Text style={[styles.small, styles.grow]}>{footnote.text}</Text>
              {mapMachine && onMapHost ? (
                <RowButton label="Map host" accessibilityLabel={`Map ${mapMachine} to a Paseo host`} onPress={handleMapHost} styles={styles} />
              ) : null}
              {footnote.showCopySetup ? (
                <RowButton label="Copy setup command" accessibilityLabel="Copy the Paseo setup command" onPress={handleCopySetup} styles={styles} />
              ) : null}
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
});
