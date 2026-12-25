import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import {
  EMPTY_LAUNCH_CATALOG,
  loadLaunchCatalog,
  matchesModelFilter,
  pickModel,
  resolveLaunchPicks,
  selectableModels,
  supportsProviderCatalog,
  type LaunchCatalog,
  type LaunchPicks,
  type ResolvedLaunchPicks,
} from "../launch-config.js";
import { Chip, SheetSection } from "./primitives.js";
import { toneColor, type Styles, type Theme, type WebPressableState } from "./styles.js";

type Paseo = PluginClientContext["paseo"];

/** Show the model filter input once the model list exceeds this count. */
export const NEW_SHEET_MODEL_FILTER_THRESHOLD = 6;

/** Shown wherever the user picked nothing, so the agent's own configuration decides. */
export const CONFIGURED_DEFAULT_LABEL = "Configured default";

export type LaunchCatalogStatus = "loading" | "ready" | "error";

const NO_PICKS: LaunchPicks = {};

/**
 * Launch options for one agent in one folder. Nothing is loaded until the user opens the options, because loading can
 * run the agent's CLI. Picks are kept per (provider, folder), so none is ever sent for another agent or folder.
 */
export function useLaunchConfig(paseo: Paseo, provider: string | null, cwd: string | undefined) {
  const paseoRef = useRef(paseo);
  paseoRef.current = paseo;
  const key = provider && supportsProviderCatalog(paseo) ? `${provider}\0${cwd ?? ""}` : null;
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [catalogs, setCatalogs] = useState<Readonly<Record<string, LaunchCatalog>>>({});
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const [picksByKey, setPicksByKey] = useState<Readonly<Record<string, LaunchPicks>>>({});
  const [modelPickerKey, setModelPickerKey] = useState<string | null>(null);
  const [modelFilter, setModelFilter] = useState("");
  const [modelFilterFocused, setModelFilterFocused] = useState(false);

  // Both compare with the current key, so another agent or folder starts closed: opening its options is its own decision.
  const open = key !== null && openKey === key;
  const modelPickerOpen = open && modelPickerKey === key;
  const catalog = key !== null ? catalogs[key] : undefined;
  const needsLoad = open && catalog === undefined;

  useEffect(() => {
    if (!needsLoad || !provider || key === null) return;
    let active = true;
    setFailedKey(null);
    void loadLaunchCatalog(paseoRef.current, provider, cwd).then(
      (loaded) => { if (active) setCatalogs((prev) => ({ ...prev, [key]: loaded })); },
      () => { if (active) setFailedKey(key); },
    );
    return () => { active = false; };
  }, [needsLoad, provider, cwd, key]);

  const picks = (key !== null ? picksByKey[key] : undefined) ?? NO_PICKS;
  const loadedCatalog = catalog ?? EMPTY_LAUNCH_CATALOG;
  const resolved = useMemo(() => resolveLaunchPicks(loadedCatalog, picks), [loadedCatalog, picks]);
  const updatePicks = (update: (prev: LaunchPicks) => LaunchPicks) => {
    if (key !== null) setPicksByKey((prev) => ({ ...prev, [key]: update(prev[key] ?? NO_PICKS) }));
  };
  const status: LaunchCatalogStatus = catalog ? "ready" : failedKey === key ? "error" : "loading";

  return {
    available: key !== null,
    open,
    status,
    catalog: loadedCatalog,
    /** Exactly what to send on launch: only explicit picks for the current agent and folder. */
    picks,
    resolved,
    modelPickerOpen,
    modelFilter,
    modelFilterFocused,
    setModelFilter,
    setModelFilterFocused,
    toggleOpen: () => setOpenKey(open ? null : key),
    toggleModelPicker: () => {
      setModelPickerKey(modelPickerOpen ? null : key);
      setModelFilter("");
    },
    selectModel: (modelId: string | null) => {
      updatePicks((prev) => pickModel(loadedCatalog, prev, modelId));
      setModelPickerKey(null);
      setModelFilter("");
    },
    selectThinking: (thinkingOptionId: string | null) => {
      updatePicks(({ thinkingOptionId: _previous, ...rest }) => (thinkingOptionId ? { ...rest, thinkingOptionId } : rest));
    },
    selectMode: (modeId: string | null) => {
      updatePicks(({ modeId: _previous, ...rest }) => (modeId ? { ...rest, modeId } : rest));
    },
  };
}

export type LaunchConfigState = ReturnType<typeof useLaunchConfig>;

function picksSummary({ model, thinking, mode }: ResolvedLaunchPicks): string {
  return [model?.label, thinking?.label, mode?.label].filter(Boolean).join(" · ") || CONFIGURED_DEFAULT_LABEL;
}

/** Style of a pressable row in one of the sheet's cards. */
export const sheetRowStyle = (styles: Styles, disabled: boolean, first: boolean, selected = false) =>
  ({ pressed, hovered, focused }: WebPressableState) => [
    styles.sortOption,
    styles.newSheetRow,
    first && { borderTopWidth: 0 },
    selected && styles.sortOptionSelected,
    hovered && !disabled && (selected ? styles.hovered : styles.surfaceHovered),
    focused && !disabled && styles.focusedInset,
    pressed && !disabled && styles.pressed,
    disabled && styles.disabled,
  ];

export function SheetChevron({ expanded, theme, styles }: { expanded: boolean; theme: Theme; styles: Styles }) {
  return (
    <View style={styles.sortOptionCheck} accessibilityElementsHidden importantForAccessibility="no">
      <Icon name={expanded ? "ChevronUp" : "ChevronDown"} size={15} color={theme.colors.foregroundMuted} />
    </View>
  );
}

/** Collapsed options row plus, once opened, the Model / Thinking / Mode sections of `NewSheet`. */
export function LaunchConfigSections({ config, starting, theme, styles }: {
  config: LaunchConfigState;
  starting: boolean;
  theme: Theme;
  styles: Styles;
}) {
  if (!config.available) return null;
  const { catalog, resolved, modelPickerOpen, modelFilter } = config;
  const summary = picksSummary(resolved);
  const models = selectableModels(catalog);
  const showModelFilter = modelPickerOpen && models.length > NEW_SHEET_MODEL_FILTER_THRESHOLD;
  const isFilteringModels = showModelFilter && modelFilter.trim().length > 0;
  const visibleModels = isFilteringModels ? models.filter((model) => matchesModelFilter(model, modelFilter)) : models;
  const modelRows = [
    ...(isFilteringModels ? [] : [{ id: null, label: CONFIGURED_DEFAULT_LABEL, description: undefined }]),
    ...visibleModels,
  ];
  const rowStyle = (first: boolean, selected = false) => sheetRowStyle(styles, starting, first, selected);
  const chevron = (expanded: boolean) => <SheetChevron expanded={expanded} theme={theme} styles={styles} />;

  return (
    <>
      <SheetSection label="Agent options" styles={styles}>
        <View style={styles.card}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Agent options, ${summary}`}
            accessibilityState={{ expanded: config.open, disabled: starting }}
            disabled={starting}
            onPress={config.toggleOpen}
            style={rowStyle(true)}
          >
            <View style={styles.grow}>
              <Text style={styles.strong} numberOfLines={1}>{summary}</Text>
            </View>
            {chevron(config.open)}
          </Pressable>
        </View>
        {config.open && config.status === "loading" ? <Text style={styles.small}>Loading options…</Text> : null}
        {config.open && config.status === "error" ? (
          <Text style={styles.small}>Could not load the options. The agent starts with its configured defaults.</Text>
        ) : null}
        {resolved.mode?.isUnattended && resolved.mode.description ? (
          <Text style={styles.warning}>{resolved.mode.description}</Text>
        ) : null}
      </SheetSection>

      {config.open && models.length > 0 ? (
        <SheetSection label="Model" styles={styles}>
          <View style={styles.card}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Model, ${resolved.model?.label ?? CONFIGURED_DEFAULT_LABEL}`}
              accessibilityState={{ expanded: modelPickerOpen, disabled: starting }}
              disabled={starting}
              onPress={config.toggleModelPicker}
              style={rowStyle(true)}
            >
              <View style={styles.grow}>
                <Text style={styles.strong} numberOfLines={1}>{resolved.model?.label ?? CONFIGURED_DEFAULT_LABEL}</Text>
                {resolved.model?.description ? <Text style={styles.small} numberOfLines={1}>{resolved.model.description}</Text> : null}
              </View>
              {chevron(modelPickerOpen)}
            </Pressable>
          </View>
          {showModelFilter ? (
            <TextInput
              accessibilityLabel="Filter models"
              placeholder={`Filter ${models.length} models…`}
              placeholderTextColor={theme.colors.foregroundMuted}
              value={modelFilter}
              onChangeText={config.setModelFilter}
              onFocus={() => config.setModelFilterFocused(true)}
              onBlur={() => config.setModelFilterFocused(false)}
              autoCapitalize="none"
              autoCorrect={false}
              editable={!starting}
              style={[styles.input, config.modelFilterFocused && styles.inputFocused]}
            />
          ) : null}
          {modelPickerOpen ? (
            <View style={styles.card}>
              <ScrollView style={styles.newSheetListCard} nestedScrollEnabled keyboardShouldPersistTaps="handled">
                <View accessibilityRole="radiogroup" accessibilityLabel="Model">
                  {modelRows.map((row, index) => {
                    const selected = (resolved.model?.id ?? null) === row.id;
                    return (
                      <Pressable
                        key={row.id ?? "configured-default"}
                        accessibilityRole="radio"
                        accessibilityState={{ checked: selected, disabled: starting }}
                        aria-checked={selected}
                        accessibilityLabel={row.description ? `${row.label}, ${row.description}` : row.label}
                        disabled={starting}
                        onPress={() => config.selectModel(row.id)}
                        style={rowStyle(index === 0, selected)}
                      >
                        <View style={styles.grow}>
                          <Text style={selected ? [styles.strong, { color: toneColor(theme, "accent") }] : styles.strong} numberOfLines={1}>
                            {row.label}
                          </Text>
                          {row.description ? <Text style={styles.small} numberOfLines={1}>{row.description}</Text> : null}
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
              </ScrollView>
            </View>
          ) : null}
          {isFilteringModels && visibleModels.length === 0 ? (
            <Text style={styles.small}>{`No models match “${modelFilter.trim()}”.`}</Text>
          ) : null}
        </SheetSection>
      ) : null}

      {config.open && resolved.thinkingOptions.length > 0 ? (
        <SheetSection label="Thinking" styles={styles}>
          <View style={styles.wrap}>
            {[{ id: null, label: CONFIGURED_DEFAULT_LABEL }, ...resolved.thinkingOptions].map((option) => (
              <Chip
                key={option.id ?? "configured-default"}
                label={option.label}
                selected={(resolved.thinking?.id ?? null) === option.id}
                disabled={starting}
                onPress={() => config.selectThinking(option.id)}
                styles={styles}
                theme={theme}
              />
            ))}
          </View>
        </SheetSection>
      ) : null}

      {config.open && catalog.modes.length > 0 ? (
        <SheetSection label="Mode" styles={styles}>
          <View style={styles.wrap}>
            {[{ id: null, label: CONFIGURED_DEFAULT_LABEL }, ...catalog.modes].map((mode) => (
              <Chip
                key={mode.id ?? "configured-default"}
                label={mode.label}
                selected={(resolved.mode?.id ?? null) === mode.id}
                disabled={starting}
                onPress={() => config.selectMode(mode.id)}
                styles={styles}
                theme={theme}
              />
            ))}
          </View>
          {resolved.mode?.description && !resolved.mode.isUnattended ? (
            <Text style={styles.small}>{resolved.mode.description}</Text>
          ) : null}
        </SheetSection>
      ) : null}
    </>
  );
}
