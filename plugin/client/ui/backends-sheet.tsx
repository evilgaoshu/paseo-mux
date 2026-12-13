import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { Modal } from "@getpaseo/plugin/client/ui";
import { EXPERIMENTAL_TAG, isExperimentalBackend } from "../../shared/experimental.js";
import type { BackendKind, BackendsHealth, MuxConnection, OverviewWorkspace } from "../../shared/rpc.js";
import {
  backendModeLabel,
  classifyBackendHealth,
  formatUnavailableBackendDetail,
  type BackendStatusLabel,
} from "../backend-health.js";
import { remoteHostOf, type StatusTone } from "../helpers.js";
import { paneBackend } from "../view.js";
import { dedupedPanesOf, indexOverview } from "../view-index.js";
import { BackendIcon, Badge, Button, ErrorText, SheetSection } from "./primitives.js";
import { SPACE, toneColor, type Navigation, type Styles, type Theme } from "./styles.js";

export { backendModeLabel };

export interface BackendStatusRow {
  readonly backend: BackendKind;
  readonly label: string;
  readonly experimental: boolean;
  readonly version: string | null;
  readonly statusLabel: BackendStatusLabel;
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

  const pushRow = (
    backend: BackendKind,
    label: string,
    entry: NonNullable<BackendsHealth["herdrCore"] | BackendsHealth["rex"] | BackendsHealth["tmux"]>,
    availableDetail: () => string,
  ) => {
    const classification = classifyBackendHealth(backend, entry);
    rows.push({
      backend,
      label,
      experimental: isExperimentalBackend(backend),
      version: entry.enabled && entry.available ? entry.version?.trim() || null : null,
      statusLabel: classification.statusLabel,
      tone: classification.tone,
      detail: !entry.enabled
        ? null
        : entry.available
          ? availableDetail()
          : formatUnavailableBackendDetail(entry),
      isError: classification.isError,
    });
  };

  if (backends.herdrCore) {
    const hc = backends.herdrCore;
    pushRow("herdr-core", "herdr-core", hc, () =>
      detailFor("herdr-core", hc.terminals, "terminal", hc.remoteTerminals),
    );
  }

  if (backends.rex) {
    const rex = backends.rex;
    pushRow("rex", "Rex", rex, () =>
      detailFor("rex", rex.sessions, "session", rex.remoteSessions),
    );
  }

  const tmux = backends.tmux;
  pushRow("tmux", "tmux", tmux, () => detailFor("tmux", tmux.sessions, "session"));

  return rows;
}

function backendRowIconColor(row: BackendStatusRow, styles: Styles, theme?: Theme): string {
  if (row.tone === "danger" || row.isError) {
    return theme ? toneColor(theme, "danger") : (styles.danger?.color ?? styles.iconText?.color ?? "currentColor");
  }
  if (row.tone === "warning") {
    return theme ? toneColor(theme, "warning") : (styles.warning?.color ?? styles.iconText?.color ?? "currentColor");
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
                  <View style={[styles.wrap, { justifyContent: "space-between" }]}>
                    <View style={[styles.row, styles.grow, { flexWrap: "wrap" }]}>
                      <View style={styles.harnessBadge} accessibilityElementsHidden importantForAccessibility="no">
                        <BackendIcon backend={row.backend} color={backendRowIconColor(row, styles, theme)} size={14} />
                      </View>
                      <Text style={styles.strong} numberOfLines={1}>{row.label}</Text>
                      {row.experimental ? <Badge label={EXPERIMENTAL_TAG} size="xs" styles={styles} /> : null}
                      {row.version ? <Text style={styles.muted} numberOfLines={1}>{row.version}</Text> : null}
                    </View>
                    <Badge label={row.statusLabel} tone={row.tone} dot size="xs" styles={styles} />
                  </View>
                  {row.detail ? (
                    <Text
                      style={[
                        row.tone === "danger" || row.isError
                          ? styles.danger
                          : row.tone === "warning"
                            ? styles.warning
                            : styles.muted,
                        { paddingLeft: 24 + SPACE.sm },
                      ]}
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
