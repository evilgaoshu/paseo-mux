import { useCallback } from "react";
import { Pressable, Text, View } from "react-native";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import type { BackendKind } from "../../shared/rpc.js";
import { backendLabel } from "../helpers-backend.js";
import { LOCAL_HOST, type BackendFilter, type HostFilter } from "../view.js";
import { BackendIcon, Button, Chip, HostIcon, SheetSection } from "./primitives.js";
import { SPACE, toneColor, type Styles, type Theme, type WebPressableState } from "./styles.js";

/**
 * Paseo-native modal picker for Host and Backend overview filters.
 * Reuses `SortSheet`'s single-select grouped radio card for `Host` and full-pill `Chip`s for `Backend`.
 */
export function FilterSheet({
  open,
  hostFilter,
  backendFilter,
  hosts,
  backends,
  hostCounts,
  backendCounts,
  unmatchedHosts,
  onChangeHost,
  onChangeBackend,
  onClearAll,
  onClose,
  theme,
  styles,
}: {
  open: boolean;
  hostFilter: HostFilter;
  backendFilter: BackendFilter;
  hosts: readonly string[];
  backends: readonly BackendKind[];
  hostCounts: Readonly<Record<string, number>>;
  backendCounts: Readonly<Record<string, number>>;
  unmatchedHosts?: ReadonlySet<string>;
  onChangeHost(next: HostFilter): void;
  onChangeBackend(next: BackendFilter): void;
  onClearAll(): void;
  onClose(): void;
  theme: Theme;
  styles: Styles;
}) {
  const onOpenChange = useCallback((next: boolean) => { if (!next) onClose(); }, [onClose]);
  const hasActiveFilter = hostFilter !== "all" || backendFilter !== "all";
  const hostChoices: readonly { id: HostFilter; label: string; count: number; remote: boolean; unmatched: boolean }[] = [
    { id: "all", label: "All hosts", count: hostCounts.all ?? 0, remote: false, unmatched: false },
    ...hosts.map((host) => ({
      id: host,
      label: host,
      count: hostCounts[host] ?? 0,
      remote: host !== LOCAL_HOST,
      unmatched: Boolean(unmatchedHosts?.has(host)),
    })),
  ];

  return (
    <Modal title="Filter panes" open={open} onOpenChange={onOpenChange}>
      <Modal.Content>
        <SheetSection label="Host" styles={styles}>
          <View style={styles.card} accessibilityRole="radiogroup" accessibilityLabel="Host">
            {hostChoices.map((option, index) => {
              const selected = hostFilter === option.id;
              const iconColor = selected ? toneColor(theme, "accent") : theme.colors.foregroundMuted;
              const spoken = option.unmatched
                ? `${option.label} (unmatched), ${option.count}`
                : `${option.label}, ${option.count}`;
              return (
                <Pressable
                  key={option.id}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: selected }}
                  aria-checked={selected}
                  accessibilityLabel={spoken}
                  onPress={() => onChangeHost(option.id)}
                  style={({ pressed, hovered, focused }: WebPressableState) => [
                    styles.sortOption,
                    index === 0 && { borderTopWidth: 0 },
                    selected && styles.sortOptionSelected,
                    hovered && (selected ? styles.hovered : styles.surfaceHovered),
                    focused && styles.focusedInset,
                    pressed && styles.pressed,
                  ]}
                >
                  {option.id === "all" ? (
                    <Icon name="Globe" size={15} color={iconColor} />
                  ) : (
                    <HostIcon remote={option.remote} color={iconColor} size={15} />
                  )}
                  <View style={[styles.row, styles.grow]}>
                    <Text style={selected ? [styles.strong, { color: toneColor(theme, "accent") }] : styles.strong} numberOfLines={1}>
                      {option.label}
                    </Text>
                    {option.unmatched ? <Text style={styles.small} numberOfLines={1}>(unmatched)</Text> : null}
                  </View>
                  <Text style={selected ? styles.chipCountOn : styles.chipCount}>{option.count}</Text>
                  {selected ? (
                    <View style={styles.sortOptionCheck} accessibilityElementsHidden importantForAccessibility="no">
                      <Icon name="Check" size={15} color={toneColor(theme, "accent")} />
                    </View>
                  ) : null}
                </Pressable>
              );
            })}
          </View>
        </SheetSection>
        {backends.length > 0 ? (
          <SheetSection label="Backend" styles={styles}>
            <View style={styles.wrap} accessibilityRole="tablist" accessibilityLabel="Backend">
              <Chip
                key="all"
                label="All"
                count={backendCounts.all ?? 0}
                selected={backendFilter === "all"}
                onPress={() => onChangeBackend("all")}
                accessibilityRole="tab"
                styles={styles}
                theme={theme}
              />
              {backends.map((backend) => {
                const selected = backendFilter === backend;
                const iconColor = selected ? toneColor(theme, "accent") : theme.colors.foregroundMuted;
                return (
                  <Chip
                    key={backend}
                    label={backendLabel(backend)}
                    count={backendCounts[backend] ?? 0}
                    selected={selected}
                    icon={<BackendIcon backend={backend} color={iconColor} size={12} />}
                    onPress={() => onChangeBackend(backend)}
                    accessibilityRole="tab"
                    styles={styles}
                    theme={theme}
                  />
                );
              })}
            </View>
          </SheetSection>
        ) : null}
        <View style={[styles.row, { justifyContent: hasActiveFilter ? "space-between" : "flex-end", paddingTop: SPACE.xs }]}>
          {hasActiveFilter ? (
            <Button
              kind="outline"
              label="Clear filters"
              accessibilityLabel="Clear filters"
              onPress={onClearAll}
              styles={styles}
            />
          ) : null}
          <Button
            kind="primary"
            label="Done"
            accessibilityLabel="Done"
            onPress={onClose}
            styles={styles}
          />
        </View>
      </Modal.Content>
    </Modal>
  );
}
