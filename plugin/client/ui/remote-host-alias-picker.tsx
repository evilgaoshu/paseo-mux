import { useCallback, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Icon, Modal, useToast } from "@getpaseo/plugin/client/ui";
import {
  configuredRemoteHostAlias,
  formatRemoteHostOptionLabel,
  type RemoteHostSummary,
} from "../helpers.js";
import type { RemoteHostsState } from "./remote-hosts.js";
import { Button, ErrorText, SheetSection } from "./primitives.js";
import { toneColor, type Styles, type Theme, type WebPressableState } from "./styles.js";

function hostSubtitle(host: RemoteHostSummary): string {
  if (host.status === "online") return host.serverId;
  const detail =
    host.status === "connecting"
      ? "connecting"
      : host.status === "error"
        ? "unreachable"
        : host.status;
  return `${host.serverId} · ${detail}`;
}

/**
 * Explicit host picker for mapping a backend-reported remote `<machine>` name to a non-current configured
 * Paseo host (`serverId`). Selecting a host only highlights it; saving always requires pressing "Save alias".
 */
export function RemoteHostAliasPicker({
  machine,
  availableHosts,
  currentAliasServerId,
  saving,
  saveError,
  onSave,
  onRemove,
  onCancel,
  theme,
  styles,
}: {
  machine: string;
  availableHosts: readonly RemoteHostSummary[];
  currentAliasServerId?: string | null;
  saving: boolean;
  saveError?: string | null;
  onSave(serverId: string): Promise<boolean> | boolean;
  onRemove?(): Promise<boolean> | boolean;
  onCancel?(): void;
  theme: Theme;
  styles: Styles;
}) {
  const initialSelected =
    currentAliasServerId && availableHosts.some((host) => host.serverId === currentAliasServerId)
      ? currentAliasServerId
      : null;
  const [selectedServerId, setSelectedServerId] = useState<string | null>(initialSelected);
  const [submitting, setSubmitting] = useState(false);

  const busy = saving || submitting;
  const selectedValid = Boolean(
    selectedServerId && availableHosts.some((host) => host.serverId === selectedServerId),
  );

  const handleConfirm = useCallback(async () => {
    if (busy || !selectedServerId) return;
    if (!availableHosts.some((host) => host.serverId === selectedServerId)) return;
    setSubmitting(true);
    try {
      await onSave(selectedServerId);
    } finally {
      setSubmitting(false);
    }
  }, [busy, selectedServerId, availableHosts, onSave]);

  const handleRemove = useCallback(async () => {
    if (busy || !onRemove) return;
    setSubmitting(true);
    try {
      await onRemove();
    } finally {
      setSubmitting(false);
    }
  }, [busy, onRemove]);

  return (
    <View style={styles.stack}>
      <View
        style={styles.card}
        accessibilityRole="radiogroup"
        accessibilityLabel={`Select Paseo host for ${machine}`}
      >
        {availableHosts.map((host, index) => {
          const selected = selectedServerId === host.serverId;
          const label = host.label.trim() || host.serverId;
          return (
            <Pressable
              key={host.serverId}
              accessibilityRole="radio"
              accessibilityState={{ checked: selected, disabled: busy }}
              aria-checked={selected}
              accessibilityLabel={formatRemoteHostOptionLabel(host, availableHosts)}
              disabled={busy}
              onPress={() => setSelectedServerId(host.serverId)}
              style={({ pressed, hovered, focused }: WebPressableState) => [
                styles.sortOption,
                index === 0 && { borderTopWidth: 0 },
                selected && styles.sortOptionSelected,
                hovered && !busy && (selected ? styles.hovered : styles.surfaceHovered),
                focused && !busy && styles.focusedInset,
                pressed && !busy && styles.pressed,
                busy && styles.disabled,
              ]}
            >
              <View style={styles.grow}>
                <Text
                  style={selected ? [styles.strong, { color: toneColor(theme, "accent") }] : styles.strong}
                  numberOfLines={1}
                >
                  {label}
                </Text>
                <Text style={styles.small} numberOfLines={1}>
                  {hostSubtitle(host)}
                </Text>
              </View>
              {selected ? (
                <View style={styles.sortOptionCheck} accessibilityElementsHidden importantForAccessibility="no">
                  <Icon name="Check" size={15} color={toneColor(theme, "accent")} />
                </View>
              ) : null}
            </Pressable>
          );
        })}
      </View>
      <ErrorText error={saveError} styles={styles} />
      <View style={styles.actions}>
        <Button
          kind="primary"
          label={busy ? "Saving…" : "Save alias"}
          disabled={busy || !selectedValid}
          onPress={() => void handleConfirm()}
          styles={styles}
        />
        {currentAliasServerId && onRemove ? (
          <Button
            kind="outline"
            label="Remove alias"
            disabled={busy}
            onPress={() => void handleRemove()}
            styles={styles}
          />
        ) : null}
        {onCancel ? (
          <Button
            kind="outline"
            label="Cancel"
            disabled={busy}
            onPress={onCancel}
            styles={styles}
          />
        ) : null}
      </View>
    </View>
  );
}

function RemoteHostAliasSheetBody({
  machine,
  remoteHosts,
  onClose,
  theme,
  styles,
}: {
  machine: string;
  remoteHosts: RemoteHostsState;
  onClose(): void;
  theme: Theme;
  styles: Styles;
}) {
  const toast = useToast();
  const availableHosts = remoteHosts.availableHosts ?? [];
  const currentAliasServerId = configuredRemoteHostAlias(machine, remoteHosts.aliases);
  const canEdit = Boolean(remoteHosts.canEditAliases && remoteHosts.setAlias);

  const handleSave = useCallback(
    async (serverId: string): Promise<boolean> => {
      if (!remoteHosts.setAlias) return false;
      const ok = await remoteHosts.setAlias(machine, serverId);
      if (ok) {
        const target = availableHosts.find((host) => host.serverId === serverId);
        const label = target?.label.trim() || serverId;
        toast.show(`Mapped ${machine} to ${label}`, { variant: "success" });
        onClose();
      }
      return ok;
    },
    [remoteHosts, machine, availableHosts, toast, onClose],
  );

  const handleRemove = useCallback(async (): Promise<boolean> => {
    if (!remoteHosts.removeAlias) return false;
    const ok = await remoteHosts.removeAlias(machine);
    if (ok) {
      toast.show(`Removed alias for ${machine}`, { variant: "info" });
      onClose();
    }
    return ok;
  }, [remoteHosts, machine, toast, onClose]);

  return (
    <>
      <Text style={styles.muted} selectable>
        {`Choose which configured Paseo host matches "${machine}". Mux saves the host's server ID and uses exact, case-sensitive matching.`}
      </Text>
      {canEdit && availableHosts.length > 0 ? (
        <SheetSection label="Configured Paseo hosts" styles={styles}>
          <RemoteHostAliasPicker
            machine={machine}
            availableHosts={availableHosts}
            currentAliasServerId={currentAliasServerId}
            saving={Boolean(remoteHosts.savingAliases)}
            saveError={remoteHosts.aliasSaveError ?? null}
            onSave={handleSave}
            onRemove={currentAliasServerId && remoteHosts.removeAlias ? handleRemove : undefined}
            onCancel={onClose}
            theme={theme}
            styles={styles}
          />
        </SheetSection>
      ) : (
        <View style={styles.stack}>
          <Text style={styles.muted}>
            {availableHosts.length === 0
              ? "No other Paseo hosts are configured yet. Connect the remote machine in Paseo first."
              : "Mux settings are not ready yet. Try again in a moment."}
          </Text>
          <View style={styles.actions}>
            {currentAliasServerId && remoteHosts.removeAlias && remoteHosts.canEditAliases ? (
              <Button
                kind="outline"
                label="Remove alias"
                disabled={Boolean(remoteHosts.savingAliases)}
                onPress={() => void handleRemove()}
                styles={styles}
              />
            ) : null}
            <Button kind="outline" label="Close" onPress={onClose} styles={styles} />
          </View>
        </View>
      )}
    </>
  );
}

/** Modal sheet triggered from a remote section's unmatched footnote to map `<machine>` -> Paseo `serverId`. */
export function RemoteHostAliasSheet({
  machine,
  remoteHosts,
  onClose,
  theme,
  styles,
}: {
  machine: string | null;
  remoteHosts: RemoteHostsState | null | undefined;
  onClose(): void;
  theme: Theme;
  styles: Styles;
}) {
  const onOpenChange = useCallback((next: boolean) => { if (!next) onClose(); }, [onClose]);
  const open = Boolean(machine && remoteHosts);
  return (
    <Modal title={machine ? `Map ${machine}` : ""} open={open} onOpenChange={onOpenChange}>
      <Modal.Content>
        {machine && remoteHosts ? (
          <RemoteHostAliasSheetBody
            key={machine}
            machine={machine}
            remoteHosts={remoteHosts}
            onClose={onClose}
            theme={theme}
            styles={styles}
          />
        ) : null}
      </Modal.Content>
    </Modal>
  );
}
