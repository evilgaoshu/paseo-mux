import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import {
  EMPTY_LAUNCH_CATALOG,
  isOnlyUnpopulatedFallback,
  loadLaunchCatalog,
  matchesModelFilter,
  resolveLaunchSelection,
  supportsProviderCatalog,
  type LaunchCatalog,
  type LaunchConfigOverride,
  type ResolvedLaunchSelection,
} from "../launch-config.js";
import { Chip, SheetSection } from "./primitives.js";
import { toneColor, type Styles, type Theme, type WebPressableState } from "./styles.js";

type Paseo = PluginClientContext["paseo"];

/** Show the model filter input once the model list exceeds this count. */
export const NEW_SHEET_MODEL_FILTER_THRESHOLD = 6;

export type LaunchCatalogStatus = "unsupported" | "idle" | "loading" | "ready" | "error";

export interface LaunchCatalogState {
  readonly status: LaunchCatalogStatus;
  readonly catalog: LaunchCatalog;
}

interface KeyedLaunchCatalogState extends LaunchCatalogState {
  readonly key: string | null;
}

/** Unconditional hook managing provider launch catalog loading, per-provider overrides, and model picker UI state. */
export function useLaunchConfig(paseo: Paseo, provider: string | null, cwd: string | undefined) {
  const supported = supportsProviderCatalog(paseo);
  const paseoRef = useRef(paseo);
  paseoRef.current = paseo;
  const cacheRef = useRef<Map<string, LaunchCatalog>>(new Map());
  const requestIdRef = useRef(0);
  const cacheKey = provider ? `${provider}\0${cwd ?? ""}` : null;
  const [catalogState, setCatalogState] = useState<KeyedLaunchCatalogState>(() => ({
    key: cacheKey,
    status: supported ? (provider ? "loading" : "idle") : "unsupported",
    catalog: EMPTY_LAUNCH_CATALOG,
  }));
  const [overridesByProvider, setOverridesByProvider] = useState<Record<string, LaunchConfigOverride>>({});
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [modelFilter, setModelFilter] = useState("");
  const [modelFilterFocused, setModelFilterFocused] = useState(false);

  useEffect(() => {
    setModelPickerOpen(false);
    setModelFilter("");
    setModelFilterFocused(false);
    if (!supported) { setCatalogState({ key: null, status: "unsupported", catalog: EMPTY_LAUNCH_CATALOG }); return; }
    if (!provider || !cacheKey) { setCatalogState({ key: null, status: "idle", catalog: EMPTY_LAUNCH_CATALOG }); return; }
    const cached = cacheRef.current.get(cacheKey);
    if (cached) { setCatalogState({ key: cacheKey, status: "ready", catalog: cached }); return; }
    const reqId = ++requestIdRef.current;
    let active = true;
    setCatalogState({ key: cacheKey, status: "loading", catalog: EMPTY_LAUNCH_CATALOG });
    void loadLaunchCatalog(paseoRef.current, provider, cwd).then(
      (catalog) => {
        if (!active || requestIdRef.current !== reqId) return;
        cacheRef.current.set(cacheKey, catalog);
        setCatalogState({ key: cacheKey, status: "ready", catalog });
      },
      () => {
        if (!active || requestIdRef.current !== reqId) return;
        setCatalogState({ key: cacheKey, status: "error", catalog: EMPTY_LAUNCH_CATALOG });
      },
    );
    return () => { active = false; };
  }, [supported, provider, cwd, cacheKey]);

  const cachedCatalog = cacheKey ? cacheRef.current.get(cacheKey) : undefined;
  const effectiveCatalogState: LaunchCatalogState = !supported
    ? { status: "unsupported", catalog: EMPTY_LAUNCH_CATALOG }
    : !provider || !cacheKey
      ? { status: "idle", catalog: EMPTY_LAUNCH_CATALOG }
      : cachedCatalog
        ? { status: "ready", catalog: cachedCatalog }
        : catalogState.key === cacheKey
          ? { status: catalogState.status, catalog: catalogState.catalog }
          : { status: "loading", catalog: EMPTY_LAUNCH_CATALOG };

  const override = provider ? overridesByProvider[provider] : undefined;
  const resolved = useMemo(
    () => resolveLaunchSelection(effectiveCatalogState.catalog, override),
    [effectiveCatalogState.catalog, override],
  );

  const selectModel = useCallback((modelId: string) => {
    if (!provider) return;
    setOverridesByProvider((prev) => ({ ...prev, [provider]: { ...prev[provider], model: modelId } }));
    setModelPickerOpen(false);
    setModelFilter("");
  }, [provider]);

  const selectThinking = useCallback((thinkingOptionId: string) => {
    if (!provider) return;
    setOverridesByProvider((prev) => ({ ...prev, [provider]: { ...prev[provider], thinkingOptionId } }));
  }, [provider]);

  const selectMode = useCallback((modeId: string) => {
    if (!provider) return;
    setOverridesByProvider((prev) => ({ ...prev, [provider]: { ...prev[provider], modeId } }));
  }, [provider]);

  const toggleModelPicker = useCallback(() => { setModelPickerOpen((open) => !open); }, []);

  return {
    catalogState: effectiveCatalogState,
    resolved,
    modelPickerOpen,
    modelFilter,
    modelFilterFocused,
    setModelFilter,
    setModelFilterFocused,
    toggleModelPicker,
    selectModel,
    selectThinking,
    selectMode,
  };
}

/** Stateless Model / Thinking / Mode sections rendered inside `NewSheet` when an agent is selected. */
export function LaunchConfigSections({
  catalogState, resolved, modelPickerOpen, modelFilter, modelFilterFocused, starting,
  onToggleModelPicker, onChangeModelFilter, onModelFilterFocusChange,
  onSelectModel, onSelectThinking, onSelectMode, theme, styles,
}: {
  catalogState: LaunchCatalogState;
  resolved: ResolvedLaunchSelection;
  modelPickerOpen: boolean;
  modelFilter: string;
  modelFilterFocused: boolean;
  starting: boolean;
  onToggleModelPicker(): void;
  onChangeModelFilter(text: string): void;
  onModelFilterFocusChange(focused: boolean): void;
  onSelectModel(modelId: string): void;
  onSelectThinking(thinkingOptionId: string): void;
  onSelectMode(modeId: string): void;
  theme: Theme;
  styles: Styles;
}) {
  if (catalogState.status === "unsupported" || catalogState.status === "idle") return null;

  const { models, modes } = catalogState.catalog;
  const { activeModel, thinkingOptions, activeThinkingId, activeMode } = resolved;
  const hasSelectableModels = models.length > 0 && !isOnlyUnpopulatedFallback(models);
  const canPickModel = hasSelectableModels && models.length > 1;
  const showModelFilter = modelPickerOpen && models.length > NEW_SHEET_MODEL_FILTER_THRESHOLD;
  const isFilteringModels = showModelFilter && modelFilter.trim().length > 0;
  const visibleModels = isFilteringModels ? models.filter((model) => matchesModelFilter(model, modelFilter)) : models;

  return (
    <>
      <SheetSection label="Model" styles={styles}>
        {catalogState.status === "loading" && models.length === 0 ? (
          <Text style={styles.small}>Loading models…</Text>
        ) : !hasSelectableModels ? (
          <Text style={styles.small}>{models[0]?.label || "Using the agent's configured default model."}</Text>
        ) : (
          <>
            <View style={styles.card}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={activeModel ? `Model, ${activeModel.label}` : "Model"}
                accessibilityState={{ expanded: modelPickerOpen, disabled: starting || !canPickModel }}
                disabled={starting || !canPickModel}
                onPress={onToggleModelPicker}
                style={({ pressed, hovered, focused }: WebPressableState) => [
                  styles.sortOption,
                  styles.newSheetRow,
                  { borderTopWidth: 0 },
                  hovered && !starting && canPickModel && styles.surfaceHovered,
                  focused && !starting && canPickModel && styles.focusedInset,
                  pressed && !starting && canPickModel && styles.pressed,
                  starting && styles.disabled,
                ]}
              >
                <View style={styles.grow}>
                  <Text style={styles.strong} numberOfLines={1}>{activeModel?.label ?? "Default"}</Text>
                  {activeModel?.description ? <Text style={styles.small} numberOfLines={1}>{activeModel.description}</Text> : null}
                </View>
                {canPickModel ? (
                  <View style={styles.sortOptionCheck} accessibilityElementsHidden importantForAccessibility="no">
                    <Icon name={modelPickerOpen ? "ChevronUp" : "ChevronDown"} size={15} color={theme.colors.foregroundMuted} />
                  </View>
                ) : null}
              </Pressable>
            </View>
            {modelPickerOpen && canPickModel ? (
              <>
                {showModelFilter ? (
                  <TextInput
                    accessibilityLabel="Filter models"
                    placeholder={`Filter ${models.length} models…`}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    value={modelFilter}
                    onChangeText={onChangeModelFilter}
                    onFocus={() => onModelFilterFocusChange(true)}
                    onBlur={() => onModelFilterFocusChange(false)}
                    autoCapitalize="none"
                    autoCorrect={false}
                    editable={!starting}
                    style={[styles.input, modelFilterFocused && styles.inputFocused]}
                  />
                ) : null}
                <View style={styles.card}>
                  <ScrollView style={styles.newSheetListCard} nestedScrollEnabled keyboardShouldPersistTaps="handled">
                    <View accessibilityRole="radiogroup" accessibilityLabel="Model">
                      {visibleModels.map((candidate, index) => {
                        const selected = activeModel?.id === candidate.id;
                        const spokenLabel = candidate.description ? `${candidate.label}, ${candidate.description}` : candidate.label;
                        return (
                          <Pressable
                            key={candidate.id}
                            accessibilityRole="radio"
                            accessibilityState={{ checked: selected, disabled: starting }}
                            aria-checked={selected}
                            accessibilityLabel={spokenLabel}
                            disabled={starting}
                            onPress={() => onSelectModel(candidate.id)}
                            style={({ pressed, hovered, focused }: WebPressableState) => [
                              styles.sortOption,
                              styles.newSheetRow,
                              index === 0 && { borderTopWidth: 0 },
                              selected && styles.sortOptionSelected,
                              hovered && !starting && (selected ? styles.hovered : styles.surfaceHovered),
                              focused && !starting && styles.focusedInset,
                              pressed && !starting && styles.pressed,
                              starting && styles.disabled,
                            ]}
                          >
                            <View style={styles.grow}>
                              <Text style={selected ? [styles.strong, { color: toneColor(theme, "accent") }] : styles.strong} numberOfLines={1}>
                                {candidate.label}
                              </Text>
                              {candidate.description ? <Text style={styles.small} numberOfLines={1}>{candidate.description}</Text> : null}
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
                {isFilteringModels && visibleModels.length === 0 ? (
                  <Text style={styles.small}>{`No models match “${modelFilter.trim()}”.`}</Text>
                ) : null}
              </>
            ) : null}
          </>
        )}
      </SheetSection>

      {thinkingOptions.length > 0 ? (
        <SheetSection label="Thinking" styles={styles}>
          <View style={styles.wrap}>
            {thinkingOptions.map((option) => (
              <Chip
                key={option.id}
                label={option.label}
                selected={activeThinkingId === option.id}
                disabled={starting}
                onPress={() => onSelectThinking(option.id)}
                styles={styles}
                theme={theme}
              />
            ))}
          </View>
        </SheetSection>
      ) : null}

      {modes.length > 0 ? (
        <SheetSection label="Mode" styles={styles}>
          <View style={styles.wrap}>
            {modes.map((mode) => (
              <Chip
                key={mode.id}
                label={mode.label}
                selected={activeMode?.id === mode.id}
                disabled={starting}
                onPress={() => onSelectMode(mode.id)}
                styles={styles}
                theme={theme}
              />
            ))}
          </View>
          {activeMode?.description ? (
            <Text style={activeMode.isUnattended ? styles.warning : styles.small}>{activeMode.description}</Text>
          ) : null}
        </SheetSection>
      ) : null}
    </>
  );
}
