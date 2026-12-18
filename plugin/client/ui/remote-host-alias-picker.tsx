import { useCallback, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import { formatRemoteHostOptionLabel, type RemoteHostSummary } from "../helpers.js";
import { Button, ErrorText } from "./primitives.js";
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
