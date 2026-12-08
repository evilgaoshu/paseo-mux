import { useCallback, useEffect } from "react";
import { Text, View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { Modal } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { muxQuotaRefreshRpc, type MuxConnection, type BackendsHealth } from "../../shared/rpc.js";
import { describeBackends, errorMessage } from "../helpers.js";
import { Button, ErrorText, SheetSection } from "./primitives.js";
import type { Styles } from "./styles.js";

/** Which terminal backends answered, and the one manual action that lives with them: refreshing Antigravity's quota. */
export function BackendsSheet({ open, onClose, connection, backends, agyEnabled, refreshQuotaKey = null, styles }: {
  open: boolean;
  onClose(): void;
  connection: MuxConnection | null;
  backends: BackendsHealth | undefined;
  agyEnabled: boolean;
  /** Set by the "Refresh Antigravity quota" command: refresh once per distinct key, so the result shows right here. */
  refreshQuotaKey?: string | null;
  styles: Styles;
}) {
  const onOpenChange = useCallback((next: boolean) => { if (!next) onClose(); }, [onClose]);
  return (
    <Modal title="Backends" open={open} onOpenChange={onOpenChange}>
      <Modal.Content>
        <SheetSection styles={styles}>
          {connection?.status === "connected" ? <Text style={styles.text}>Connected · {connection.version}</Text> : null}
          {connection?.status === "unavailable" ? <ErrorText error={`No terminal backend is reachable: ${connection.error}`} styles={styles} /> : null}
          {describeBackends(backends).map((line) => <Text key={line} style={styles.muted} selectable>{line}</Text>)}
          <Text style={styles.small}>Change the backend mode, socket or binary path in Settings → Plugins → paseo-mux.</Text>
        </SheetSection>
        {agyEnabled ? <AgyQuota refreshKey={open ? refreshQuotaKey : null} styles={styles} /> : null}
      </Modal.Content>
    </Modal>
  );
}

function leftPct(usedPercent: number): number {
  return Math.max(0, Math.min(100, 100 - Math.round(usedPercent)));
}

/** Command keys already acted on: remounting the screen with the same URL must not refresh again. */
const handledRefreshKeys = new Set<string>();

/** Antigravity's quota is never polled: it refreshes only when someone asks. */
function AgyQuota({ refreshKey, styles }: { refreshKey: string | null; styles: Styles }) {
  const refreshQuota = useRpc(muxQuotaRefreshRpc);
  const { isPending, error, data, mutate } = useMutation({ mutationFn: () => refreshQuota({ adapterId: "agy" }) });
  useEffect(() => {
    if (!refreshKey || handledRefreshKeys.has(refreshKey)) return;
    handledRefreshKeys.add(refreshKey);
    mutate();
  }, [refreshKey, mutate]);
  const summary = data
    ? (data.groups && data.groups.length > 1
        ? data.groups
            .map((group) => {
              const parts = [
                group.weekly ? `Weekly ${leftPct(group.weekly.usedPercent)}% left` : null,
                group.fiveHour ? `5h ${leftPct(group.fiveHour.usedPercent)}% left` : null,
              ].filter(Boolean);
              return parts.length > 0 ? `${group.label}: ${parts.join(", ")}` : null;
            })
            .filter(Boolean)
            .join(" · ")
        : [
            data.fiveHour ? `5h: ${leftPct(data.fiveHour.usedPercent)}% left` : null,
            data.weekly ? `Weekly: ${leftPct(data.weekly.usedPercent)}% left` : null,
          ].filter(Boolean).join(" · ")) || "Quota refreshed"
    : null;
  return (
    <SheetSection label="Antigravity quota" styles={styles}>
      <View style={styles.wrap}>
        <Button label={isPending ? "Refreshing…" : "Refresh quota"} disabled={isPending} onPress={() => { if (!isPending) mutate(); }} styles={styles} />
        {summary ? <Text style={styles.muted}>{summary}</Text> : null}
      </View>
      <ErrorText error={error ? errorMessage(error) : null} styles={styles} />
    </SheetSection>
  );
}
