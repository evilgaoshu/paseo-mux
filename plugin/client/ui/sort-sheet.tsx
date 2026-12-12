import { useCallback } from "react";
import { Pressable, Text, View } from "react-native";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import {
  OVERVIEW_GROUP_OPTIONS,
  overviewGroupOption,
  type OverviewGroupBy,
  type OverviewSort,
  type SortDirection,
} from "../view.js";
import { Chip, GroupByIcon, SheetSection } from "./primitives.js";
import { toneColor, type Styles, type Theme, type WebPressableState } from "./styles.js";

/**
 * Paseo-native modal picker for overview grouping & sort direction.
 * Tapping a different dimension switches to it using its natural default direction; tapping the already-selected
 * dimension flips its sort direction. The Order chips let the user set ascending/descending explicitly.
 */
export function SortSheet({ open, sort, onChange, onClose, theme, styles }: {
  open: boolean;
  sort: OverviewSort;
  onChange(next: OverviewSort): void;
  onClose(): void;
  theme: Theme;
  styles: Styles;
}) {
  const onOpenChange = useCallback((next: boolean) => { if (!next) onClose(); }, [onClose]);
  const activeOption = overviewGroupOption(sort.by);
  const directionChoices: readonly { dir: SortDirection; label: string }[] =
    sort.by === "activity"
      ? [
          { dir: "desc", label: activeOption.descLabel },
          { dir: "asc", label: activeOption.ascLabel },
        ]
      : [
          { dir: "asc", label: activeOption.ascLabel },
          { dir: "desc", label: activeOption.descLabel },
        ];

  const selectDimension = (by: OverviewGroupBy, defaultDir: SortDirection) => {
    if (by === sort.by) {
      onChange({ by, dir: sort.dir === "asc" ? "desc" : "asc" });
    } else {
      onChange({ by, dir: defaultDir });
    }
    onClose();
  };

  const selectDirection = (dir: SortDirection) => {
    onChange({ by: sort.by, dir });
    onClose();
  };

  return (
    <Modal title="Sort & group" open={open} onOpenChange={onOpenChange}>
      <Modal.Content>
        <SheetSection label="Group by" styles={styles}>
          <View style={styles.card} accessibilityRole="radiogroup" accessibilityLabel="Group by">
            {OVERVIEW_GROUP_OPTIONS.map((option, index) => {
              const selected = sort.by === option.id;
              const iconColor = selected ? toneColor(theme, "accent") : theme.colors.foregroundMuted;
              return (
                <Pressable
                  key={option.id}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: selected }}
                  accessibilityLabel={`${option.label}, ${option.description}`}
                  onPress={() => selectDimension(option.id, option.defaultDir)}
                  style={({ pressed, hovered, focused }: WebPressableState) => [
                    styles.sortOption,
                    index === 0 && { borderTopWidth: 0 },
                    selected && styles.sortOptionSelected,
                    hovered && (selected ? styles.hovered : styles.surfaceHovered),
                    focused && styles.focusedInset,
                    pressed && styles.pressed,
                  ]}
                >
                  <GroupByIcon groupBy={option.id} color={iconColor} size={15} />
                  <View style={styles.grow}>
                    <Text style={selected ? [styles.strong, { color: toneColor(theme, "accent") }] : styles.strong} numberOfLines={1}>
                      {option.label}
                    </Text>
                    <Text style={styles.small} numberOfLines={1}>{option.description}</Text>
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
        </SheetSection>
        <SheetSection label="Order" styles={styles}>
          <View style={styles.wrap} accessibilityRole="tablist" accessibilityLabel="Order">
            {directionChoices.map((choice) => (
              <Chip
                key={choice.dir}
                label={choice.label}
                selected={sort.dir === choice.dir}
                onPress={() => selectDirection(choice.dir)}
                accessibilityRole="tab"
                styles={styles}
                theme={theme}
              />
            ))}
          </View>
        </SheetSection>
      </Modal.Content>
    </Modal>
  );
}
