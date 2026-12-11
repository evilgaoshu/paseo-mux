import { useCallback } from "react";
import { Text } from "react-native";
import { Modal } from "@getpaseo/plugin/client/ui";
import type { MuxConnection, BackendsHealth } from "../../shared/rpc.js";
import { describeBackends } from "../helpers.js";
import { ErrorText, SheetSection } from "./primitives.js";
import type { Styles } from "./styles.js";

/** Which terminal backends answered and where to change their settings. */
export function BackendsSheet({ open, onClose, connection, backends, styles }: {
  open: boolean;
  onClose(): void;
  connection: MuxConnection | null;
  backends: BackendsHealth | undefined;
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
      </Modal.Content>
    </Modal>
  );
}
