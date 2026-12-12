import { useCallback } from "react";
import { Text, View } from "react-native";
import { Modal } from "@getpaseo/plugin/client/ui";
import type { BackendKind, BackendsHealth, MuxConnection } from "../../shared/rpc.js";
import type { StatusTone } from "../helpers.js";
import { BackendIcon, Badge, ErrorText, SheetSection } from "./primitives.js";
import { SPACE, toneColor, type Styles, type Theme } from "./styles.js";

export interface BackendStatusRow {
  readonly backend: BackendKind;
  readonly label: string;
  readonly statusLabel: "Connected" | "Available" | "Unavailable" | "Disabled";
  readonly tone: StatusTone;
  readonly detail: string | null;
  readonly isError: boolean;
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

/** Structured status rows for each backend reported by `mux.overview`. */
export function backendStatusRows(backends: BackendsHealth | undefined): BackendStatusRow[] {
  if (!backends) return [];
  const rows: BackendStatusRow[] = [];

  if (backends.herdrCore) {
    const hc = backends.herdrCore;
    if (!hc.enabled) {
      rows.push({
        backend: "herdr-core",
        label: "herdr-core",
        statusLabel: "Disabled",
        tone: "muted",
        detail: null,
        isError: false,
      });
    } else if (hc.available) {
      const local = `${hc.terminals} ${hc.terminals === 1 ? "terminal" : "terminals"}`;
      const remote = hc.remoteTerminals && hc.remoteTerminals > 0 ? ` (+${hc.remoteTerminals} remote)` : "";
      const count = `${local}${remote}`;
      const parts = [hc.version?.trim() || null, count].filter(Boolean);
      rows.push({
        backend: "herdr-core",
        label: "herdr-core",
        statusLabel: "Connected",
        tone: "success",
        detail: parts.join(" · "),
        isError: false,
      });
    } else {
      rows.push({
        backend: "herdr-core",
        label: "herdr-core",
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
        statusLabel: "Disabled",
        tone: "muted",
        detail: null,
        isError: false,
      });
    } else if (rex.available) {
      const local = `${rex.sessions} ${rex.sessions === 1 ? "session" : "sessions"}`;
      const remote = rex.remoteSessions && rex.remoteSessions > 0 ? ` (+${rex.remoteSessions} remote)` : "";
      const count = `${local}${remote}`;
      const parts = [rex.version?.trim() || null, count].filter(Boolean);
      rows.push({
        backend: "rex",
        label: "Rex",
        statusLabel: "Connected",
        tone: "success",
        detail: parts.join(" · "),
        isError: false,
      });
    } else {
      rows.push({
        backend: "rex",
        label: "Rex",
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
      statusLabel: "Disabled",
      tone: "muted",
      detail: null,
      isError: false,
    });
  } else if (tmux.available) {
    const count = `${tmux.sessions} ${tmux.sessions === 1 ? "session" : "sessions"}`;
    const parts = [tmux.version?.trim() || null, count].filter(Boolean);
    rows.push({
      backend: "tmux",
      label: "tmux",
      statusLabel: "Available",
      tone: "success",
      detail: parts.join(" · "),
      isError: false,
    });
  } else {
    rows.push({
      backend: "tmux",
      label: "tmux",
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
export function BackendsSheet({ open, onClose, connection, backends, styles, theme }: {
  open: boolean;
  onClose(): void;
  connection: MuxConnection | null;
  backends: BackendsHealth | undefined;
  styles: Styles;
  theme?: Theme;
}) {
  const onOpenChange = useCallback((next: boolean) => { if (!next) onClose(); }, [onClose]);
  const rows = backendStatusRows(backends);

  return (
    <Modal title="Backends" open={open} onOpenChange={onOpenChange}>
      <Modal.Content>
        <SheetSection styles={styles}>
          {connection?.status === "connected" ? (
            <View style={[styles.row, { justifyContent: "space-between", flexWrap: "wrap" }]}>
              <Text style={styles.strong} selectable>Connected · {connection.version}</Text>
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
          <Text style={styles.small}>Change the backend mode, socket or binary path in Settings → Plugins → Mux.</Text>
        </SheetSection>
      </Modal.Content>
    </Modal>
  );
}
