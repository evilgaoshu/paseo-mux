import { useCallback } from "react";
import { Text, View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { Modal } from "@getpaseo/plugin/client/react-native";
import { useMutation } from "@tanstack/react-query";
import { muxQuotaRefreshAgyRpc, type MuxConnection, type BackendsHealth } from "../../shared/rpc.js";
import { describeBackends, errorMessage } from "../helpers.js";
import { Button, ErrorText, SheetSection } from "./primitives.js";
import type { Styles } from "./styles.js";

/** Which terminal backends answered, and the one manual action that lives with them: refreshing Antigravity's quota. */
export function BackendsSheet({ open, onClose, connection, backends, agyEnabled, styles }: {
  open: boolean;
  onClose(): void;
  connection: MuxConnection | null;
  backends: BackendsHealth | undefined;
  agyEnabled: boolean;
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
        {agyEnabled ? <AgyQuota styles={styles} /> : null}
      </Modal.Content>
    </Modal>
  );
}

/** Antigravity's quota is never polled: it refreshes only when someone asks. */
function AgyQuota({ styles }: { styles: Styles }) {
  const refreshQuota = useRpc(muxQuotaRefreshAgyRpc);
  const { isPending, error, data, mutate } = useMutation({ mutationFn: () => refreshQuota({}) });
  const summary = data
    ? [
        data.fiveHour ? `5h: ${Math.round(data.fiveHour.usedPercent)}% used` : null,
        data.weekly ? `Weekly: ${Math.round(data.weekly.usedPercent)}% used` : null,
      ].filter(Boolean).join(" · ") || "Quota refreshed"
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
