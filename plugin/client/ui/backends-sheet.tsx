import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { Modal } from "@getpaseo/plugin/client/ui";
import type { BackendKind, BackendsHealth, MuxConnection, OverviewWorkspace } from "../../shared/rpc.js";
import { remoteHostOf, type StatusTone } from "../helpers.js";
import { dedupedPanesOf, indexOverview, paneBackend } from "../view.js";
import { BackendIcon, Badge, Button, ErrorText, SheetSection } from "./primitives.js";
import { SPACE, toneColor, type Navigation, type Styles, type Theme } from "./styles.js";

export interface BackendStatusRow {
  readonly backend: BackendKind;
  readonly label: string;
  readonly version: string | null;
  readonly statusLabel: "Connected" | "Available" | "Unavailable" | "Disabled";
  readonly tone: StatusTone;
  readonly detail: string | null;
  readonly isError: boolean;
}

interface BackendLocalityCounts {
  total: number;
  local: number;
  remote: number;
}

function summarizeBackendCounts(workspaces: readonly OverviewWorkspace[]): {
  totalPanes: number;
  byBackend: Map<BackendKind, BackendLocalityCounts>;
} {
  const byBackend = new Map<BackendKind, BackendLocalityCounts>();
  let totalPanes = 0;
  for (const { pane } of dedupedPanesOf(indexOverview(workspaces))) {
    totalPanes++;
    const backend = paneBackend(pane.item.agent, pane.item.workspace);
    if (!backend) continue;
    const entry = byBackend.get(backend) ?? { total: 0, local: 0, remote: 0 };
    entry.total++;
    if (remoteHostOf(pane.item.agent.terminalId)) entry.remote++;
    else entry.local++;
    byBackend.set(backend, entry);
  }
  return { totalPanes, byBackend };
}

function formatLocalityCount(counts: BackendLocalityCounts): string {
  const noun = counts.total === 1 ? "pane" : "panes";
  if (counts.total === 0) return "0 panes";
  if (counts.local > 0 && counts.remote > 0) {
    return `${counts.total} ${noun} · ${counts.local} local · ${counts.remote} remote`;
  }
  if (counts.remote > 0) {
    return `${counts.total} ${noun} · ${counts.remote} remote`;
  }
  return `${counts.total} ${noun} · local`;
}

/** Human-readable description of the configured backend discovery mode. */
export function backendModeLabel(mode: BackendsHealth["mode"]): string {
  switch (mode) {
    case "auto":
      return "Auto (herdr-core + Rex + tmux)";
    case "herdr-core":
      return "herdr-core only";
    case "rex":
      return "Rex only";
    case "tmux":
      return "tmux only";
  }
}

/** Structured status rows for each backend reported by `mux.overview` (reconciled with live Overview pane counts when supplied). */
export function backendStatusRows(
  backends: BackendsHealth | undefined,
  workspaces?: readonly OverviewWorkspace[],
): BackendStatusRow[] {
  if (!backends) return [];
  const summary = workspaces !== undefined ? summarizeBackendCounts(workspaces) : null;
  const rows: BackendStatusRow[] = [];

  const detailFor = (
    backend: BackendKind,
    fallbackCount: number,
    fallbackUnit: "terminal" | "session",
    fallbackRemote?: number,
  ): string => {
    if (summary) {
      return formatLocalityCount(summary.byBackend.get(backend) ?? { total: 0, local: 0, remote: 0 });
    }
    const unit = fallbackCount === 1 ? fallbackUnit : `${fallbackUnit}s`;
    const remoteSuffix = fallbackRemote && fallbackRemote > 0 ? ` (+${fallbackRemote} remote)` : "";
    return `${fallbackCount} ${unit}${remoteSuffix}`;
  };

  if (backends.herdrCore) {
    const hc = backends.herdrCore;
    if (!hc.enabled) {
      rows.push({
        backend: "herdr-core",
        label: "herdr-core",
        version: null,
        statusLabel: "Disabled",
        tone: "muted",
        detail: null,
        isError: false,
      });
    } else if (hc.available) {
      rows.push({
        backend: "herdr-core",
        label: "herdr-core",
        version: hc.version?.trim() || null,
        statusLabel: "Connected",
        tone: "success",
        detail: detailFor("herdr-core", hc.terminals, "terminal", hc.remoteTerminals),
        isError: false,
      });
    } else {
      rows.push({
        backend: "herdr-core",
        label: "herdr-core",
        version: null,
        statusLabel: "Unavailable",
        tone: "danger",
        detail: hc.error?.trim() || null,
        isError: true,
      });
    }
  }

  if (backends.rex) {
    const rex = backends.rex;
    if (!rex.enabled) {
      rows.push({
        backend: "rex",
        label: "Rex",
        version: null,
        statusLabel: "Disabled",
        tone: "muted",
        detail: null,
        isError: false,
      });
    } else if (rex.available) {
      rows.push({
        backend: "rex",
        label: "Rex",
        version: rex.version?.trim() || null,
        statusLabel: "Connected",
        tone: "success",
        detail: detailFor("rex", rex.sessions, "session", rex.remoteSessions),
        isError: false,
      });
    } else {
      rows.push({
        backend: "rex",
        label: "Rex",
        version: null,
        statusLabel: "Unavailable",
        tone: "danger",
        detail: rex.error?.trim() || null,
        isError: true,
      });
    }
  }

  const tmux = backends.tmux;
  if (!tmux.enabled) {
    rows.push({
      backend: "tmux",
      label: "tmux",
      version: null,
      statusLabel: "Disabled",
      tone: "muted",
      detail: null,
      isError: false,
    });
  } else if (tmux.available) {
    rows.push({
      backend: "tmux",
      label: "tmux",
      version: tmux.version?.trim() || null,
      statusLabel: "Available",
      tone: "success",
      detail: detailFor("tmux", tmux.sessions, "session"),
      isError: false,
    });
  } else {
    rows.push({
      backend: "tmux",
      label: "tmux",
      version: null,
      statusLabel: "Unavailable",
      tone: "danger",
      detail: tmux.error?.trim() || null,
      isError: true,
    });
  }

  return rows;
}

function backendRowIconColor(row: BackendStatusRow, styles: Styles, theme?: Theme): string {
  if (row.isError) {
    return theme ? toneColor(theme, "danger") : (styles.danger?.color ?? styles.iconText?.color ?? "currentColor");
  }
  if (row.tone === "muted") {
    return theme ? theme.colors.foregroundMuted : (styles.muted?.color ?? styles.iconText?.color ?? "currentColor");
  }
  return theme ? theme.colors.foreground : (styles.text?.color ?? styles.iconText?.color ?? "currentColor");
}

/** Which terminal backends answered and where to change their settings. */
export function BackendsSheet({ open, onClose, connection, backends, workspaces, navigation, styles, theme }: {
  open: boolean;
  onClose(): void;
  connection: MuxConnection | null;
  backends: BackendsHealth | undefined;
  workspaces?: readonly OverviewWorkspace[];
  navigation?: Navigation;
  styles: Styles;
  theme?: Theme;
}) {
  const [settingsHint, setSettingsHint] = useState<string | null>(null);
  const onOpenChange = useCallback((next: boolean) => {
    if (!next) {
      setSettingsHint(null);
      onClose();
    }
  }, [onClose]);
  const openMuxSettings = useCallback(() => {
    const opener = (navigation as { openSettings?: (pluginId: string) => void } | undefined)?.openSettings;
    if (typeof opener === "function") {
      setSettingsHint(null);
      onClose();
      opener("mux");
      return;
    }
    setSettingsHint("Open Settings → Plugins → Mux in Paseo (or Cmd+K → Mux settings) to configure backends.");
  }, [navigation, onClose]);

  const rows = backendStatusRows(backends, workspaces);
  const totalPanes = workspaces !== undefined ? summarizeBackendCounts(workspaces).totalPanes : null;

  return (
    <Modal title="Backends" open={open} onOpenChange={onOpenChange}>
      <Modal.Content>
        <SheetSection styles={styles}>
          {connection?.status === "connected" ? (
            <View style={[styles.row, { justifyContent: "space-between", flexWrap: "wrap" }]}>
              <Text style={styles.strong} selectable>
                {totalPanes !== null ? `Backends · ${totalPanes} ${totalPanes === 1 ? "pane" : "panes"}` : "Connected"}
              </Text>
              <Badge label="Online" tone="success" dot size="xs" styles={styles} />
            </View>
          ) : null}
          {connection?.status === "unavailable" ? (
            <ErrorText error={`No terminal backend is reachable: ${connection.error}`} styles={styles} />
          ) : null}
          {backends ? (
            <Text style={styles.muted} selectable>Backend mode: {backendModeLabel(backends.mode)}</Text>
          ) : null}
          {rows.length > 0 ? (
            <View style={styles.card}>
              {rows.map((row, index) => (
                <View
                  key={row.backend}
                  style={[
                    { paddingHorizontal: SPACE.md, paddingVertical: SPACE.sm + 2, gap: SPACE.xs },
                    index > 0 && styles.paneRowDivider,
                  ]}
                >
                  <View style={[styles.row, { justifyContent: "space-between" }]}>
                    <View style={[styles.row, styles.grow]}>
                      <View style={styles.harnessBadge} accessibilityElementsHidden importantForAccessibility="no">
                        <BackendIcon backend={row.backend} color={backendRowIconColor(row, styles, theme)} size={14} />
                      </View>
                      <Text style={styles.strong} numberOfLines={1}>{row.label}</Text>
                      {row.version ? <Text style={styles.muted} numberOfLines={1}>{row.version}</Text> : null}
                    </View>
                    <Badge label={row.statusLabel} tone={row.tone} dot size="xs" styles={styles} />
                  </View>
                  {row.detail ? (
                    <Text
                      style={[row.isError ? styles.danger : styles.muted, { paddingLeft: 24 + SPACE.sm }]}
                      selectable
                    >
                      {row.detail}
                    </Text>
                  ) : null}
                </View>
              ))}
            </View>
          ) : null}
          <View style={[styles.row, { justifyContent: "space-between", flexWrap: "wrap" }]}>
            <Text style={[styles.small, styles.grow]}>Settings → Plugins → Mux</Text>
            <Button
              kind="secondary"
              label="Open Mux settings"
              accessibilityLabel="Open Mux settings"
              onPress={openMuxSettings}
              styles={styles}
            />
          </View>
          {settingsHint ? <Text style={styles.small} selectable>{settingsHint}</Text> : null}
        </SheetSection>
      </Modal.Content>
    </Modal>
  );
}
