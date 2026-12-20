import type { ReactNode } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { backendLabel, statusFilterIconTone } from "./helpers.js";
import {
  defaultOverviewSort,
  overviewGroupOption,
  PANE_FILTERS,
  type BackendFilter,
  type HostFilter,
  type OverviewSort,
  type PaneFilter,
} from "./view.js";
import { isFocusOutlineSuppressed, recordBlurEvent, recordFocusEvent } from "./ui/focus-visible.js";
import { Chip, IconButton, SearchIcon, SortDirectionIcon, SortIcon, StatusIcon } from "./ui/primitives.js";
import { toneColor, type Styles, type WebPressableState } from "./ui/styles.js";

/** The compact (phone) search box sits beside the Filter and Sort buttons and fits ~25 characters, so its hint is shorter. */
export const SEARCH_PLACEHOLDER = "Search agents, terminals, hosts, folders";
export const SEARCH_PLACEHOLDER_COMPACT = "Search agents, folders";

export interface OverviewControlsProps {
  search: string;
  searchFocused: boolean;
  setSearch: (next: string) => void;
  clearSearch: () => void;
  handleSearchFocus: () => void;
  handleSearchBlur: () => void;
  filter: PaneFilter;
  setFilter: (next: PaneFilter) => void;
  counts: Record<PaneFilter, number>;
  activeHost: HostFilter;
  setHostFilter: (next: HostFilter) => void;
  activeBackend: BackendFilter;
  setBackendFilter: (next: BackendFilter) => void;
  activeSort: OverviewSort;
  openFilter: () => void;
  openSort: () => void;
  compact: boolean;
  theme: PluginScreenProps["theme"];
  styles: Styles;
}

/**
 * Renders the search box, Filter/Sort sheet triggers, status filter chip row, and removable active Host/Backend filter
 * pills. Returned as an element (not a component type) so the search `TextInput` keeps focus across re-renders.
 */
export function renderOverviewControls({
  search,
  searchFocused,
  setSearch,
  clearSearch,
  handleSearchFocus,
  handleSearchBlur,
  filter,
  setFilter,
  counts,
  activeHost,
  setHostFilter,
  activeBackend,
  setBackendFilter,
  activeSort,
  openFilter,
  openSort,
  compact,
  theme,
  styles,
}: OverviewControlsProps): ReactNode {
  const activeSortOption = overviewGroupOption(activeSort.by);
  const activeSortDirectionLabel = activeSort.dir === "asc" ? activeSortOption.ascLabel : activeSortOption.descLabel;
  const defaultSort = defaultOverviewSort(compact);
  const isCustomSort = activeSort.by !== defaultSort.by || activeSort.dir !== defaultSort.dir;
  const sortIconColor = compact && isCustomSort ? toneColor(theme, "accent") : theme.colors.foregroundMuted;
  const activeFilterCount = (activeHost !== "all" ? 1 : 0) + (activeBackend !== "all" ? 1 : 0);
  const filterIconColor = activeFilterCount > 0 ? toneColor(theme, "accent") : theme.colors.foregroundMuted;
  const visibleFilters = PANE_FILTERS.filter(({ id }) => id === "all" || id === filter || counts[id] > 0);

  return (
    <View style={styles.stack}>
      <View style={styles.searchRow}>
        <View style={[styles.searchBox, styles.grow, searchFocused && styles.searchBoxFocused]}>
          <View style={styles.searchIcon} accessibilityElementsHidden importantForAccessibility="no">
            <SearchIcon color={searchFocused ? theme.colors.foreground : theme.colors.foregroundMuted} size={14} />
          </View>
          <TextInput
            accessibilityLabel="Search panes"
            placeholder={compact ? SEARCH_PLACEHOLDER_COMPACT : SEARCH_PLACEHOLDER}
            placeholderTextColor={theme.colors.foregroundMuted}
            value={search}
            onChangeText={setSearch}
            onFocus={handleSearchFocus}
            onBlur={handleSearchBlur}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            clearButtonMode="never"
            style={styles.search}
          />
          {search.length > 0 ? (
            <IconButton icon="X" label="Clear search" onPress={clearSearch} styles={styles} />
          ) : null}
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={activeFilterCount > 0 ? `Filter panes (${activeFilterCount} active)` : "Filter panes"}
          accessibilityHint="Opens Host and Backend filters"
          onPress={openFilter}
          onFocus={recordFocusEvent}
          onBlur={recordBlurEvent}
          style={({ pressed, hovered, focused }: WebPressableState) => [
            styles.sortTrigger,
            activeFilterCount > 0 && styles.filterTriggerActive,
            hovered && styles.controlHovered,
            focused && !isFocusOutlineSuppressed() && styles.focused,
            pressed && styles.pressed,
          ]}
        >
          <View accessibilityElementsHidden importantForAccessibility="no">
            <Icon name="SlidersHorizontal" size={14} color={filterIconColor} />
          </View>
          {compact ? (
            activeFilterCount > 0 ? (
              <Text style={styles.filterTriggerTextActive} numberOfLines={1}>{activeFilterCount}</Text>
            ) : null
          ) : (
            <Text
              style={activeFilterCount > 0 ? styles.filterTriggerTextActive : styles.sortTriggerText}
              numberOfLines={1}
            >
              {activeFilterCount > 0 ? `Filter · ${activeFilterCount}` : "Filter"}
            </Text>
          )}
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Sort and group: ${activeSortOption.label}, ${activeSortDirectionLabel}`}
          accessibilityHint="Opens grouping and sort options"
          onPress={openSort}
          onFocus={recordFocusEvent}
          onBlur={recordBlurEvent}
          style={({ pressed, hovered, focused }: WebPressableState) => [
            styles.sortTrigger,
            hovered && styles.controlHovered,
            focused && !isFocusOutlineSuppressed() && styles.focused,
            pressed && styles.pressed,
          ]}
        >
          <View accessibilityElementsHidden importantForAccessibility="no">
            <SortIcon color={sortIconColor} size={14} />
          </View>
          {compact ? null : <Text style={styles.sortTriggerText} numberOfLines={1}>{activeSortOption.label}</Text>}
          <View style={styles.sortTriggerDir} accessibilityElementsHidden importantForAccessibility="no">
            <SortDirectionIcon dir={activeSort.dir} color={sortIconColor} size={12} />
          </View>
        </Pressable>
      </View>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.filterRowSingle}
      >
        <View style={styles.filterRowSingle} accessibilityRole="tablist" accessibilityLabel="Status">
          {visibleFilters.map(({ id, label }) => {
            const selected = filter === id;
            const iconTone = statusFilterIconTone(id);
            const iconColor = selected
              ? toneColor(theme, "accent")
              : iconTone && iconTone !== "muted"
                ? toneColor(theme, iconTone)
                : theme.colors.foregroundMuted;
            return (
              <Chip
                key={id}
                label={label}
                count={counts[id]}
                selected={selected}
                tone={id === "blocked" ? "warning" : id === "finished" ? "success" : undefined}
                icon={id === "all" ? undefined : <StatusIcon filter={id} color={iconColor} size={12} />}
                onPress={() => setFilter(id)}
                accessibilityRole="tab"
                styles={styles}
                theme={theme}
              />
            );
          })}
        </View>
        {!compact && activeHost !== "all" ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Clear host filter: ${activeHost}`}
            onPress={() => setHostFilter("all")}
            onFocus={recordFocusEvent}
            onBlur={recordBlurEvent}
            style={({ pressed, hovered, focused }: WebPressableState) => [
              styles.chipOn,
              hovered && styles.hovered,
              focused && !isFocusOutlineSuppressed() && styles.focused,
              pressed && styles.pressed,
            ]}
          >
            <Text style={styles.chipTextOn} numberOfLines={1}>{`Host: ${activeHost}`}</Text>
            <View accessibilityElementsHidden importantForAccessibility="no">
              <Icon name="X" size={12} color={toneColor(theme, "accent")} />
            </View>
          </Pressable>
        ) : null}
        {!compact && activeBackend !== "all" ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Clear backend filter: ${backendLabel(activeBackend)}`}
            onPress={() => setBackendFilter("all")}
            onFocus={recordFocusEvent}
            onBlur={recordBlurEvent}
            style={({ pressed, hovered, focused }: WebPressableState) => [
              styles.chipOn,
              hovered && styles.hovered,
              focused && !isFocusOutlineSuppressed() && styles.focused,
              pressed && styles.pressed,
            ]}
          >
            <Text style={styles.chipTextOn} numberOfLines={1}>{`Backend: ${backendLabel(activeBackend)}`}</Text>
            <View accessibilityElementsHidden importantForAccessibility="no">
              <Icon name="X" size={12} color={toneColor(theme, "accent")} />
            </View>
          </Pressable>
        ) : null}
      </ScrollView>
      {compact && activeFilterCount > 0 ? (
        <View style={styles.wrap}>
          {activeHost !== "all" ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Clear host filter: ${activeHost}`}
              onPress={() => setHostFilter("all")}
              onFocus={recordFocusEvent}
              onBlur={recordBlurEvent}
              style={({ pressed, hovered, focused }: WebPressableState) => [
                styles.chipOn,
                hovered && styles.hovered,
                focused && !isFocusOutlineSuppressed() && styles.focused,
                pressed && styles.pressed,
              ]}
            >
              <Text style={styles.chipTextOn} numberOfLines={1}>{`Host: ${activeHost}`}</Text>
              <View accessibilityElementsHidden importantForAccessibility="no">
                <Icon name="X" size={12} color={toneColor(theme, "accent")} />
              </View>
            </Pressable>
          ) : null}
          {activeBackend !== "all" ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Clear backend filter: ${backendLabel(activeBackend)}`}
              onPress={() => setBackendFilter("all")}
              onFocus={recordFocusEvent}
              onBlur={recordBlurEvent}
              style={({ pressed, hovered, focused }: WebPressableState) => [
                styles.chipOn,
                hovered && styles.hovered,
                focused && !isFocusOutlineSuppressed() && styles.focused,
                pressed && styles.pressed,
              ]}
            >
              <Text style={styles.chipTextOn} numberOfLines={1}>{`Backend: ${backendLabel(activeBackend)}`}</Text>
              <View accessibilityElementsHidden importantForAccessibility="no">
                <Icon name="X" size={12} color={toneColor(theme, "accent")} />
              </View>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
