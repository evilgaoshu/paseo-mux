import { useCallback, useEffect, useMemo } from "react";
import { Text, View } from "react-native";
import type { PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import * as pluginClient from "@getpaseo/plugin/client";
import type { PluginSidebarItemProps, PluginWorkspaceRowBadgeItemProps } from "@getpaseo/plugin/client";
import * as PaseoUi from "@getpaseo/plugin/client/ui";
import { Icon, SidebarRow } from "@getpaseo/plugin/client/ui";
import { cachedWorkspaceAttentionCounts, overviewAttentionCounts } from "./badges.js";
import type { OverviewWorkspace } from "../shared/rpc.js";
import { setLocalHostId } from "./cross-host-viewer.js";
import { OVERVIEW_SCREEN_ID } from "./helpers.js";
import { useOverview } from "./ui/hooks.js";
import { paletteFor } from "./ui/styles.js";
import { useRegisterToast } from "./ui/toast-hook.js";

const workspaceDirGroupBy = (ws: PluginWorkspaceSnapshot) => ws.directory;
const EMPTY_WORKSPACES: readonly OverviewWorkspace[] = [];
const workspaceDirListCache = new WeakMap<readonly unknown[], readonly string[] | undefined>();

function extractWorkspaceDirectories(rawWorkspaceGroups: unknown): readonly string[] | undefined {
  if (!Array.isArray(rawWorkspaceGroups)) return undefined;
  if (workspaceDirListCache.has(rawWorkspaceGroups)) {
    return workspaceDirListCache.get(rawWorkspaceGroups);
  }
  const dirs: string[] = [];
  for (const entry of rawWorkspaceGroups as readonly unknown[]) {
    if (typeof entry === "string") {
      if (entry) dirs.push(entry);
    } else if (entry && typeof entry === "object") {
      const record = entry as { key?: unknown; directory?: unknown };
      if (typeof record.key === "string" && record.key) dirs.push(record.key);
      else if (typeof record.directory === "string" && record.directory) dirs.push(record.directory);
    }
  }
  const result = dirs.length > 0 ? dirs : undefined;
  workspaceDirListCache.set(rawWorkspaceGroups, result);
  return result;
}

function optionalExport<M extends object, K extends keyof M>(mod: M, key: K): M[K] | undefined {
  return key in mod ? mod[key] : undefined;
}

function useOptionalWorkspace(workspaceId: string) {
  const hook = optionalExport(pluginClient, "useWorkspace");
  return typeof hook === "function" ? hook(workspaceId) : null;
}

function useOptionalWorkspacesByDir(hostId: string | undefined) {
  const query = useMemo(
    () => (hostId ? { hosts: [hostId], groupBy: workspaceDirGroupBy } : { groupBy: workspaceDirGroupBy }),
    [hostId],
  );
  const hook = optionalExport(pluginClient, "useWorkspaces");
  return typeof hook === "function" ? hook(query) : undefined;
}

export function MuxSidebarItem({ host, theme, currentScreen, openScreen }: PluginSidebarItemProps) {
  useRegisterToast();
  useEffect(() => {
    setLocalHostId(host?.id);
  }, [host?.id]);
  const open = useCallback(() => openScreen({ screenId: OVERVIEW_SCREEN_ID }), [openScreen]);
  const { query } = useOverview(host?.id);
  const workspaces = query.data?.workspaces ?? EMPTY_WORKSPACES;
  const { blocked, finished } = useMemo(
    () => overviewAttentionCounts(workspaces),
    [workspaces],
  );
  const palette = paletteFor(theme);
  const trailing =
    blocked > 0 || finished > 0 ? (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        {blocked > 0 ? (
          <View
            testID="mux-sidebar-badge-blocked"
            accessible
            accessibilityLabel={`${blocked} blocked`}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 3,
              paddingHorizontal: 6,
              paddingVertical: 2,
              borderRadius: 9999,
              backgroundColor: palette.warningTint,
            }}
          >
            <Icon name="CircleAlert" size={11} color={palette.statusWarning} />
            <Text style={{ color: palette.statusWarning, fontSize: 11, fontWeight: "600" }}>{blocked}</Text>
          </View>
        ) : null}
        {finished > 0 ? (
          <View
            testID="mux-sidebar-badge-finished"
            accessible
            accessibilityLabel={`${finished} finished`}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 3,
              paddingHorizontal: 6,
              paddingVertical: 2,
              borderRadius: 9999,
              backgroundColor: palette.successTint,
            }}
          >
            <Icon name="CircleCheck" size={11} color={palette.statusSuccess} />
            <Text style={{ color: palette.statusSuccess, fontSize: 11, fontWeight: "600" }}>{finished}</Text>
          </View>
        ) : null}
      </View>
    ) : undefined;
  return (
    <SidebarRow
      icon="SquareTerminal"
      label="Mux"
      active={currentScreen?.screenId === OVERVIEW_SCREEN_ID}
      onPress={open}
      trailing={trailing}
    />
  );
}

export function MuxWorkspaceRowBadge({ workspaceId, host }: PluginWorkspaceRowBadgeItemProps) {
  const workspace = useOptionalWorkspace(workspaceId);
  const rawWorkspaceGroups = useOptionalWorkspacesByDir(host?.id);
  const allWorkspaceDirectories = useMemo(
    () => extractWorkspaceDirectories(rawWorkspaceGroups),
    [rawWorkspaceGroups],
  );
  const { query } = useOverview(host?.id);
  const workspaces = query.data?.workspaces ?? EMPTY_WORKSPACES;
  const { blocked, finished } = useMemo(
    () => cachedWorkspaceAttentionCounts(workspaces, workspace?.directory, allWorkspaceDirectories),
    [workspaces, workspace?.directory, allWorkspaceDirectories],
  );
  const WorkspaceRowBadge = optionalExport(PaseoUi, "WorkspaceRowBadge");
  if (!WorkspaceRowBadge || (blocked === 0 && finished === 0)) return null;
  return (
    <>
      {blocked > 0 ? (
        <WorkspaceRowBadge
          icon="CircleAlert"
          label={String(blocked)}
          tone="warning"
          accessibilityLabel={`${blocked} Mux ${blocked === 1 ? "agent" : "agents"} blocked`}
        />
      ) : null}
      {finished > 0 ? (
        <WorkspaceRowBadge
          icon="CircleCheck"
          label={String(finished)}
          tone="success"
          accessibilityLabel={`${finished} Mux ${finished === 1 ? "agent" : "agents"} finished`}
        />
      ) : null}
    </>
  );
}
