import type {
  ProviderCatalog, ProviderConfigChanges, ProviderConfigState, ProviderModel, ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import { InputValidationFreezeError } from "./backend/types.js";
import type { AgentInfo } from "./backend/protocol.js";
import type {
  ConfigTarget,
  ConfigureContext,
  ConfigureTarget,
  HarnessAdapter,
  HarnessConfig,
  HarnessModel,
  PermissionModesSpec,
  TranscriptSnapshot,
} from "./harness/types.js";
import type { MuxHarnessSession } from "./session.js";
import { evaluateBusyVerdict } from "./busy-verdict.js";
import {
  configureCapabilitiesOf,
  isIdleAgentStatus,
  readIdleScreenConfig,
  readIdleScreenMode,
  supportsConfigure,
  supportsConfigureModel,
  supportsConfigureThinking,
  supportsLiveReadConfig,
  validateConfigureChanges,
  withTimeout,
} from "./config-capabilities.js";
import { MODE_CHANGE_TEXT, MODEL_CHANGE_TEXT, PARKED_CHANGE_TEXT, ScreenModeEvidence, settleModeSwitch, switchableModes } from "./config-mode.js";
import { applyTerminalOverlayFromRejection, terminalOverlayBlockMessage } from "./slash-commands.js";
import { MUX_ORIGIN_OPTION, NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import { remoteHostOf } from "../shared/remote.js";

export {
  configureCapabilitiesOf,
  supportsConfigure,
  supportsConfigureModel,
  supportsConfigureThinking,
  supportsLiveReadConfig,
};

export const CATALOG_STALE_MS = 5 * 60 * 1000;
const READ_TIMEOUT_MS = 8000;
const REFRESH_TIMEOUT_MS = 4000;
const SCREEN_CONFIG_REFRESH_MS = 10_000;

export interface ModelCacheOptions {
  /** Whether the adapter can launch new panes; attach-only adapters use an attach-only fallback label. */
  canLaunch?: boolean;
  /** Optional permission modes declared by the adapter (exposed even before model discovery completes). */
  permissionModes?: PermissionModesSpec;
}

const DEFAULT_FALLBACK_MODEL_LABEL = "Configured default";
const ATTACH_ONLY_FALLBACK_MODEL_LABEL = "Attach existing terminal pane only";
const MAX_OBSERVED_RUNTIME_MODELS = 64;

const THINKING_LABEL_MAP: Readonly<Record<string, string>> = {
  off: "Off",
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra",
  max: "Max",
  ultra: "Ultra",
};

function formatThinkingOptionLabel(level: string): string {
  return THINKING_LABEL_MAP[level.toLowerCase()] ?? level;
}

function formatObservedModelDisplay(modelId: string): { label: string; description?: string } {
  const slash = modelId.lastIndexOf("/");
  if (slash > 0 && slash < modelId.length - 1) {
    return { label: modelId.slice(slash + 1), description: modelId.slice(0, slash) };
  }
  return { label: modelId };
}

/** Install-wide model list from the most recent successful config read of any session. */
export class ModelCache {
  private config: HarnessConfig | null = null;
  private readAt = 0;
  private liveRevision = 0;
  private readonly fallbackModelLabel: string;
  private readonly permissionModes: PermissionModesSpec | undefined;
  private readonly observedRuntime = new Map<string, Set<string>>();

  constructor(options?: ModelCacheOptions) {
    this.fallbackModelLabel =
      options?.canLaunch === false ? ATTACH_ONLY_FALLBACK_MODEL_LABEL : DEFAULT_FALLBACK_MODEL_LABEL;
    this.permissionModes = options?.permissionModes;
  }
  update(config: HarnessConfig, options?: { live?: boolean }): void {
    this.config = config;
    this.readAt = Date.now();
    if (options?.live) this.liveRevision += 1;
  }
  get models(): readonly HarnessModel[] | null { return this.config?.models ?? null; }
  get empty(): boolean { return this.config === null; }
  get stale(): boolean { return this.config === null || Date.now() - this.readAt > CATALOG_STALE_MS; }

  /** True when the catalog currently exposes `NATIVE_DEFAULT_MODEL` as a selectable model. */
  hasNativeDefaultModel(): boolean {
    if (!this.config || this.config.models.length === 0) return true;
    return this.config.models.some((model) => model.id === NATIVE_DEFAULT_MODEL);
  }

  /**
   * Record a runtime model (and optional thinking level) observed from a live session so Paseo's
   * built-in composer model and thinking selectors can resolve it even when the static catalog
   * lacks the entry (e.g. degraded sessions, custom proxy models, or full version IDs).
   */
  observeRuntime(modelId: string | null | undefined, thinkingLevel?: string | null): boolean {
    const id = typeof modelId === "string" ? modelId.trim() : "";
    if (!id || id === NATIVE_DEFAULT_MODEL) return false;
    const rawLevel = typeof thinkingLevel === "string" ? thinkingLevel.trim() : "";
    const level = rawLevel && rawLevel.toLowerCase() !== "off" ? rawLevel : "";

    const existing = this.observedRuntime.get(id);
    if (existing) {
      // Touch insertion order for simple bounded LRU eviction.
      this.observedRuntime.delete(id);
      this.observedRuntime.set(id, existing);
      if (!level || existing.has(level)) return false;
      existing.add(level);
      return true;
    }

    if (this.observedRuntime.size >= MAX_OBSERVED_RUNTIME_MODELS) {
      const oldest = this.observedRuntime.keys().next().value;
      if (oldest !== undefined) this.observedRuntime.delete(oldest);
    }
    const levels = new Set<string>();
    if (level) levels.add(level);
    this.observedRuntime.set(id, levels);
    return true;
  }

  /** Deterministic fingerprint of live runtime updates/observations, or `null` on cold start. */
  observedKey(): string | null {
    if (this.observedRuntime.size === 0 && this.liveRevision === 0) return null;
    const entries = [...this.observedRuntime.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([id, levels]) => [id, [...levels].sort()] as const);
    return JSON.stringify([this.liveRevision, entries]);
  }

  catalog(): ProviderCatalog {
    const config = this.config;
    let models: ProviderModel[];
    if (!config || config.models.length === 0) {
      models = [{ id: NATIVE_DEFAULT_MODEL, label: this.fallbackModelLabel, isDefault: true }];
    } else {
      const labelCount = new Map<string, number>();
      for (const model of config.models) labelCount.set(model.label, (labelCount.get(model.label) ?? 0) + 1);
      models = config.models.map((model): ProviderModel => {
        const description = model.description ?? model.provider;
        const thinkingOptions = model.thinkingLevels.length
          ? [
              ...(model.allowThinkingOff === false ? [] : [{ id: "off", label: "Off" }]),
              ...model.thinkingLevels.map((level) => ({
                id: level,
                label: model.thinkingLevelLabels?.[level] ?? level,
              })),
            ]
          : undefined;
        return {
          id: model.id,
          label: (labelCount.get(model.label) ?? 0) > 1 && model.provider ? `${model.label} (${model.provider})` : model.label,
          ...(description ? { description } : {}),
          ...(model.contextWindow !== undefined ? { contextWindowMaxTokens: model.contextWindow } : {}),
          ...(thinkingOptions ? { thinkingOptions } : {}),
          ...(model.defaultThinkingLevel ? { defaultThinkingOptionId: model.defaultThinkingLevel } : {}),
          ...(config.model === model.id ? { isDefault: true } : {}),
        };
      });
    }

    const modeFields = {
      modes: [...(this.permissionModes?.modes ?? [])],
      ...(this.permissionModes?.defaultMode ? { defaultMode: this.permissionModes.defaultMode } : {}),
    };

    if (this.observedRuntime.size === 0) return { models, ...modeFields };

    for (const [modelId, levels] of this.observedRuntime) {
      const existingIndex = models.findIndex(
        (candidate) => candidate.id === modelId || Boolean(candidate.aliases?.includes(modelId)),
      );
      if (existingIndex >= 0) {
        if (levels.size === 0) continue;
        const existing = models[existingIndex]!;
        const currentOptions = existing.thinkingOptions ?? [];
        const missing = [...levels].filter((level) => !currentOptions.some((opt) => opt.id === level));
        if (missing.length > 0) {
          models[existingIndex] = {
            ...existing,
            thinkingOptions: [
              ...currentOptions,
              ...missing.map((level) => ({ id: level, label: formatThinkingOptionLabel(level) })),
            ],
          };
        }
        continue;
      }

      const { label, description } = formatObservedModelDisplay(modelId);
      const thinkingOptions =
        levels.size > 0
          ? [...levels].map((level) => ({ id: level, label: formatThinkingOptionLabel(level) }))
          : undefined;
      models.push({
        id: modelId,
        label,
        ...(description ? { description } : {}),
        ...(thinkingOptions ? { thinkingOptions } : {}),
      });
    }

    return { models, ...modeFields };
  }
}

interface Selection { model: string | null; thinkingLevel: string | null; mode: string | null; }
interface PendingRequest { answered: boolean; }

/** Model and thinking selection state of one session; the session owns it, the adapter performs the I/O. */
export class ConfigController {
  readonly cache: ModelCache;
  private config: HarnessConfig | null = null;
  private selection: Selection | null = null;
  private emittedKey: string | null = null;
  private initialModel: string | undefined;
  private initialThinkingOption: string | undefined;
  private initialMode: string | undefined;
  private resetSeed: { model?: string; thinkingOption?: string; mode?: string } | null = null;
  private resetSeedAuthoritative = false;
  private publishedModel: string | undefined;
  private publishedThinkingOption: string | undefined;
  private publishedMode: string | undefined;
  private readonly screenMode = new ScreenModeEvidence();
  private publishedAuthoritative = false;
  private lastScreenConfigAt = -Infinity;
  private readonly answers = new Map<PendingRequest, (message: string, code: string) => void>();

  constructor(private readonly session: MuxHarnessSession) {
    this.cache =
      session.deps.modelCache ??
      new ModelCache({
        canLaunch: Boolean(session.adapter.launch),
        ...(session.adapter.permissionModes ? { permissionModes: session.adapter.permissionModes } : {}),
      });
  }

  private normalizeSelection(selection: {
    model?: string | null;
    thinkingOption?: string | null;
  }): { model?: string; thinkingOption?: string } {
    if (typeof this.adapter.normalizeModelConfig === "function") {
      return this.adapter.normalizeModelConfig(selection, this.models());
    }
    const rawModel = typeof selection.model === "string" ? selection.model.trim() : "";
    const model = rawModel && rawModel !== NATIVE_DEFAULT_MODEL ? rawModel : undefined;
    const rawThinking = typeof selection.thinkingOption === "string" ? selection.thinkingOption.trim() : "";
    const thinkingOption = rawThinking || undefined;
    return {
      ...(model ? { model } : {}),
      ...(thinkingOption ? { thinkingOption } : {}),
    };
  }

  private isNonReasoningCatalogModel(modelId: string | null | undefined): boolean {
    if (!modelId) return false;
    const model = this.models()?.find((candidate) => candidate.id === modelId);
    return Boolean(model && model.thinkingLevels.length === 0);
  }

  private normalizeMode(mode: unknown): string | undefined {
    const raw = typeof mode === "string" ? mode.trim() : "";
    if (!raw) return undefined;
    if (this.adapter.permissionModes && !this.adapter.permissionModes.modes.some((candidate) => candidate.id === raw)) {
      return undefined;
    }
    return raw;
  }

  /** Seed inherited (or authoritative post-reset) model/thinking/mode so Turn 0 publishes them before transcript evidence arrives. */
  seedResetConfig(
    seed: { model?: string | null; thinkingOption?: string | null; mode?: string | null },
    options?: { authoritative?: boolean },
  ): void {
    const normalized = this.normalizeSelection(seed);
    const mode = this.normalizeMode(seed.mode);
    const authoritative = options?.authoritative === true;
    this.resetSeedAuthoritative = authoritative;
    this.resetSeed =
      authoritative || normalized.model || normalized.thinkingOption || mode
        ? { ...normalized, ...(mode ? { mode } : {}) }
        : null;
  }

  /** Record the initial Paseo session config so Turn 0 launch mode and `muxOrigin` reflect the launched settings. */
  seedInitialConfig(
    config: Pick<ProviderSessionConfig, "model" | "thinkingOption" | "mode">,
    options?: { seedMode?: boolean },
  ): void {
    const normalized = this.normalizeSelection(config);
    if (this.resetSeedAuthoritative) {
      this.initialModel = this.resetSeed?.model;
      this.initialThinkingOption = this.resetSeed?.thinkingOption;
    } else {
      this.initialModel = normalized.model ?? this.resetSeed?.model;
      this.initialThinkingOption = normalized.thinkingOption ?? this.resetSeed?.thinkingOption;
    }
    this.initialMode =
      options?.seedMode === false
        ? undefined
        : (this.normalizeMode(config.mode) ?? this.resetSeed?.mode);
  }

  /** Effective Paseo-side model, thinking, and mode selection currently known for this session. */
  effectiveConfig(): { model?: string; thinkingOption?: string; mode?: string } {
    const model = this.publishedModel ?? this.initialModel;
    const thinkingOption = this.publishedThinkingOption ?? this.initialThinkingOption;
    const mode = this.publishedMode ?? this.initialMode;
    return {
      ...(model ? { model } : {}),
      ...(thinkingOption ? { thinkingOption } : {}),
      ...(mode ? { mode } : {}),
    };
  }

  /** Last published Paseo-side model/thinking selection (used by telemetry so live switches surface immediately). */
  publishedConfig(): { model?: string; thinkingOption?: string; authoritative: boolean } {
    return {
      ...(this.publishedModel !== undefined ? { model: this.publishedModel } : {}),
      ...(this.publishedThinkingOption !== undefined ? { thinkingOption: this.publishedThinkingOption } : {}),
      authoritative: this.publishedAuthoritative,
    };
  }

  private get adapter(): HarnessAdapter { return this.session.adapter; }
  private models(): readonly HarnessModel[] | null { return this.config?.models ?? this.cache.models; }

  /**
   * Look up a reliable cached/live model context window for `modelId` without guessing across
   * ambiguous names or conflicting providers.
   */
  contextWindowForModel(modelId: string): number | undefined {
    const models = this.models();
    if (!models || models.length === 0) return undefined;
    const valid = (model: HarnessModel | undefined): number | undefined =>
      model && typeof model.contextWindow === "number" && Number.isFinite(model.contextWindow) && model.contextWindow > 0
        ? model.contextWindow
        : undefined;
    const exact = models.find((m) => m.id === modelId);
    if (exact) return valid(exact);
    const lower = modelId.toLowerCase();
    const ci = models.find((m) => m.id.toLowerCase() === lower);
    if (ci) return valid(ci);
    const qualified = models.find((m) => m.provider && `${m.provider}/${m.id}`.toLowerCase() === lower);
    if (qualified) return valid(qualified);
    const slashIdx = lower.lastIndexOf("/");
    if (slashIdx < 0) {
      // Bare transcript model id (e.g. "big-model"): match provider-prefixed catalog entry only if unambiguous.
      const bareMatches = models.filter((m) => {
        const idLower = m.id.toLowerCase();
        const mSlash = idLower.lastIndexOf("/");
        return mSlash >= 0 && idLower.slice(mSlash + 1) === lower;
      });
      return bareMatches.length === 1 ? valid(bareMatches[0]) : undefined;
    }
    // Provider-prefixed transcript model id (e.g. "custom/big-model"): match bare catalog entry only if unambiguous.
    const bare = lower.slice(slashIdx + 1);
    const bareMatches = models.filter((m) => !m.id.includes("/") && m.id.toLowerCase() === bare);
    return bareMatches.length === 1 ? valid(bareMatches[0]) : undefined;
  }
  private target(): ConfigTarget | null {
    const { occupant, sessionRef } = this.session.state.binding;
    return occupant && sessionRef ? { pid: occupant.pid, ref: sessionRef, instanceId: occupant.instanceId } : null;
  }

  /** Map the known selection to Paseo's config state. */
  private stateOf(selection: Selection | null, providerOptions?: NonNullable<ProviderConfigState["providerOptions"]>): ProviderConfigState {
    const model = selection?.model ? this.models()?.find((candidate) => candidate.id === selection.model) : undefined;
    let thinkingOption: string | undefined;
    if (selection && model) {
      if (model.thinkingLevels.length) {
        const level = selection.thinkingLevel;
        if (level !== null && level !== "") {
          thinkingOption = level;
        } else if (model.allowThinkingOff !== false) {
          thinkingOption = "off";
        }
      }
    } else if (selection?.model && selection.thinkingLevel !== null) {
      thinkingOption = selection.thinkingLevel;
    }
    return {
      ...(selection?.model ? { model: selection.model } : {}),
      ...(selection?.mode ? { mode: selection.mode } : {}),
      ...(thinkingOption !== undefined ? { thinkingOption } : {}),
      models: [],
      modes: [...(this.adapter.permissionModes?.modes ?? [])],
      thinkingOptions: [],
      ...(providerOptions ? { providerOptions } : {}),
    };
  }

  /** Emit `session.config` for the current selection; `force` re-emits an unchanged one. */
  private publish(
    force = false,
    providerOptions?: NonNullable<ProviderConfigState["providerOptions"]>,
    options?: { authoritative?: boolean },
  ): boolean {
    if (!this.selection) return false;
    const state = this.stateOf(this.selection, providerOptions);
    const key = JSON.stringify([state.model ?? null, state.thinkingOption ?? null, state.mode ?? null]);
    if (!force && !providerOptions && key === this.emittedKey) {
      if (options?.authoritative) {
        this.publishedAuthoritative = true;
        this.publishedModel = state.model;
        this.publishedThinkingOption = state.thinkingOption;
        if (state.model === undefined) this.initialModel = undefined;
        if (state.thinkingOption === undefined) this.initialThinkingOption = undefined;
      }
      return false;
    }
    this.emittedKey = key;
    this.publishedMode = state.mode;
    if (state.mode === undefined) this.initialMode = undefined;
    if (options?.authoritative) {
      this.publishedAuthoritative = true;
      this.publishedModel = state.model;
      this.publishedThinkingOption = state.thinkingOption;
      if (state.model === undefined) this.initialModel = undefined;
      if (state.thinkingOption === undefined) this.initialThinkingOption = undefined;
    } else {
      this.publishedAuthoritative = false;
      if (state.model !== undefined) this.publishedModel = state.model;
      if (state.thinkingOption !== undefined) {
        this.publishedThinkingOption = state.thinkingOption;
      } else if (state.model !== undefined && this.isNonReasoningCatalogModel(state.model)) {
        this.publishedThinkingOption = undefined;
        this.initialThinkingOption = undefined;
      }
    }
    const shouldRefreshOrigin =
      providerOptions?.[MUX_ORIGIN_OPTION] !== null &&
      (providerOptions?.[MUX_ORIGIN_OPTION] !== undefined || this.session.isOriginPublishable());
    const nextOrigin = shouldRefreshOrigin ? this.session.originOptionValue() : null;
    const nextProviderOptions =
      nextOrigin !== null
        ? { ...providerOptions, [MUX_ORIGIN_OPTION]: nextOrigin }
        : providerOptions;
    const nextState: ProviderConfigState = nextProviderOptions
      ? { ...state, providerOptions: nextProviderOptions }
      : state;
    this.session.emit({ type: "session.config", sessionId: this.session.sessionId, config: nextState });
    return true;
  }

  /** Emit a `session.config` update carrying `providerOptions`, preserving any known model/thinking selection. */
  publishProviderOptions(providerOptions: NonNullable<ProviderConfigState["providerOptions"]>): void {
    if (this.publish(false, providerOptions)) return;
    this.session.emit({
      type: "session.config",
      sessionId: this.session.sessionId,
      config: this.stateOf(null, providerOptions),
    });
  }

  /** Send the known selection again when it is not what Paseo has on record for the chat (see `MuxHarnessSession.announceConfig`). */
  reannounce(recorded: { model?: string; thinkingOption?: string }): void {
    const { model, thinkingOption } = this.publishedConfig();
    if (!model || (model === recorded.model && (!thinkingOption || thinkingOption === recorded.thinkingOption))) return;
    this.publish(true, undefined, { authoritative: this.publishedAuthoritative });
  }

  /** Read live config through the adapter. Returns null (never throws) when unavailable. */
  private async read(timeoutMs: number, signal?: AbortSignal): Promise<HarnessConfig | null> {
    const target = this.target();
    const readConfig = this.adapter.readConfig?.bind(this.adapter);
    if (!target || !readConfig || this.session.isAborted || signal?.aborted) return null;
    const parent = signal ? AbortSignal.any([this.session.signal, signal]) : this.session.signal;
    try {
      const config = await withTimeout((readSignal) => readConfig(target, readSignal), parent, timeoutMs);
      if (this.session.isAborted || signal?.aborted) return null;
      this.cache.update(config, { live: true });
      return config;
    } catch { return null; }
  }

  private adopt(config: HarnessConfig): void {
    this.resetSeed = null;
    this.resetSeedAuthoritative = false;
    if (config.models.length > 0) this.config = config;
    const snapshot = this.session.state.snapshot;
    const mode = this.screenMode.resolve(snapshot, this.selection?.mode ?? this.initialMode ?? null);
    if (snapshot?.mode === null) this.initialMode = undefined;
    this.selection = { model: config.model, thinkingLevel: config.thinkingLevel, mode };
    this.cache.observeRuntime(config.model, config.thinkingLevel);
  }

  private isBackendFallback(): boolean {
    return Boolean(this.session.state.binding.occupant?.instanceId.startsWith("backend:"));
  }

  /** After a successful open validation: read once and announce the selection. Optional UX, so failures are silent. */
  async initialRead(options?: { providerOptions?: NonNullable<ProviderConfigState["providerOptions"]> }): Promise<boolean> {
    const mergedPatch = options?.providerOptions;
    if (supportsLiveReadConfig(this.adapter) && !this.isBackendFallback()) {
      const config = await this.read(READ_TIMEOUT_MS);
      if (config) {
        this.adopt(config);
        return this.publish(false, mergedPatch, { authoritative: true });
      }
    } else if (this.session.state.outcome === "active") {
      // Read-only model/thinking/mode reporting from transcript for harnesses without `session.configure` (or backend-fallback panes).
      const snapshot = this.session.state.snapshot;
      const resolvedMode = this.screenMode.resolve(snapshot, this.selection?.mode ?? this.initialMode ?? null);
      if (snapshot?.mode === null) this.initialMode = undefined;
      if (snapshot && (snapshot.model !== undefined || snapshot.thinkingLevel !== undefined)) {
        this.resetSeed = null;
        this.resetSeedAuthoritative = false;
        const normalized = this.normalizeSelection({ model: snapshot.model, thinkingOption: snapshot.thinkingLevel });
        const rawLevel = normalized.thinkingOption === "off" ? null : (normalized.thinkingOption ?? null);
        const resolvedLevel = this.isNonReasoningCatalogModel(normalized.model) ? null : rawLevel;
        this.selection = { model: normalized.model ?? null, thinkingLevel: resolvedLevel, mode: resolvedMode };
        this.cache.observeRuntime(this.selection.model, this.selection.thinkingLevel);
        if (this.selection.model || this.selection.thinkingLevel || this.selection.mode) {
          return this.publish(false, mergedPatch);
        }
      } else if (resolvedMode !== null && !this.resetSeed) {
        this.selection = {
          model: this.selection?.model ?? null,
          thinkingLevel: this.selection?.thinkingLevel ?? null,
          mode: resolvedMode,
        };
        return this.publish(false, mergedPatch);
      }
    }
    if (this.session.state.outcome === "active" && this.resetSeed) {
      const seed = this.resetSeed;
      const authoritative = this.resetSeedAuthoritative;
      this.resetSeed = null;
      this.resetSeedAuthoritative = false;
      const snapshot = this.session.state.snapshot;
      const normalized = this.normalizeSelection(seed);
      const rawLevel = normalized.thinkingOption === "off" ? null : (normalized.thinkingOption ?? null);
      const resolvedLevel = this.isNonReasoningCatalogModel(normalized.model) ? null : rawLevel;
      const resolvedMode = this.screenMode.resolve(snapshot, seed.mode ?? this.initialMode ?? null);
      if (snapshot?.mode === null) this.initialMode = undefined;
      const selection: Selection = { model: normalized.model ?? null, thinkingLevel: resolvedLevel, mode: resolvedMode };
      const state = this.stateOf(selection, mergedPatch);
      this.selection = selection;
      this.cache.observeRuntime(
        selection.model,
        state.thinkingOption === "off" ? null : (state.thinkingOption ?? null),
      );
      if (authoritative || state.model || state.thinkingOption || state.mode) {
        return this.publish(authoritative, mergedPatch, authoritative ? { authoritative: true } : undefined);
      }
    }
    return false;
  }

  /** Catalog refresh: updates the shared model list only, never this session's selection. */
  async refreshModels(signal?: AbortSignal): Promise<boolean> {
    if (!supportsLiveReadConfig(this.adapter) || this.session.state.outcome !== "active" || !this.session.state.connected) return false;
    return (await this.read(REFRESH_TIMEOUT_MS, signal)) !== null;
  }

  /** Lightweight 0-turn idle screen refresh via `adapter.parseScreenConfig` / `parseScreenMode` (never clobbers on unknown screens). */
  async refreshScreenConfigIfIdle(agent: AgentInfo, generation: number, options?: { force?: boolean; opening?: boolean }): Promise<void> {
    const { session } = this;
    const { state } = session;
    if (
      (!this.adapter.parseScreenConfig && !this.adapter.parseScreenMode) || supportsLiveReadConfig(this.adapter) ||
      state.outcome !== "active" || state.terminalOverlay !== "closed" || state.admitting || state.configuring ||
      state.tracker.activeTurn !== null || !isIdleAgentStatus(agent.agent_status) ||
      (state.snapshot?.chainIds.length ?? 0) > 0 || !state.paneId ||
      (!options?.force && session.now() - this.lastScreenConfigAt < SCREEN_CONFIG_REFRESH_MS)
    ) return;
    if (!options?.opening) this.lastScreenConfigAt = session.now();
    // Only a stand-in until the transcript has a mode record; from then on the transcript decides.
    const recorded = () => state.snapshot?.mode !== undefined;
    const mode = recorded()
      ? null
      : await readIdleScreenMode({ adapter: this.adapter, paneId: state.paneId, request: session.deps.request, signal: session.signal });
    if (!session.current(generation) || state.outcome !== "active" || state.admitting || state.configuring || state.tracker.activeTurn !== null) return;
    if (mode !== null && !recorded()) this.adoptIdleScreenMode(mode);
    if (!this.adapter.parseScreenConfig) return;
    await this.ensureCatalogLoaded();
    if (!session.current(generation) || state.outcome !== "active" || state.admitting || state.configuring) return;
    const observed = await readIdleScreenConfig({
      adapter: this.adapter, paneId: state.paneId, request: session.deps.request, signal: session.signal, models: this.models(),
    });
    if (
      !observed?.model || !session.current(generation) || state.outcome !== "active" ||
      state.admitting || state.configuring || state.tracker.activeTurn !== null
    ) return;
    const normalized = this.normalizeSelection({
      model: observed.model,
      ...(observed.thinkingLevel !== undefined ? { thinkingOption: observed.thinkingLevel } : {}),
    });
    if (!normalized.model) return;
    const current = this.selection ?? { model: null, thinkingLevel: null, mode: this.initialMode ?? null };
    const nextThinking = observed.thinkingLevel === undefined
      ? current.thinkingLevel
      : normalized.thinkingOption === "off" || observed.thinkingLevel === null ? null : (normalized.thinkingOption ?? null);
    this.resetSeed = null;
    this.resetSeedAuthoritative = false;
    this.selection = {
      model: normalized.model,
      thinkingLevel: this.isNonReasoningCatalogModel(normalized.model) ? null : nextThinking,
      mode: current.mode,
    };
    this.cache.observeRuntime(this.selection.model, this.selection.thinkingLevel);
    this.publish(false, undefined, { authoritative: true });
    // Metrics wait for the first reconcile: Paseo does not hear events sent while opening, and they are not sent twice.
    if (!options?.opening) session.publishSnapshotTelemetry(state.snapshot);
  }

  private async ensureCatalogLoaded(): Promise<void> {
    if (!this.cache.empty || typeof this.adapter.readCatalog !== "function" || this.session.isAborted) return;
    try {
      const catalog = await withTimeout(
        (signal) => this.adapter.readCatalog!({ cwd: this.session.state.binding.cwd, host: this.session.deps.host, signal }),
        this.session.signal,
        REFRESH_TIMEOUT_MS,
      );
      if (catalog && !this.session.isAborted) this.cache.update(catalog);
    } catch { /* best-effort catalog population */ }
  }

  /** Terminal-made changes arrive through the transcript; compare against the previous snapshot, then dedupe against what was emitted. */
  onSnapshot(previous: TranscriptSnapshot | null, snapshot: TranscriptSnapshot): void {
    const hasModels = Boolean(this.models());
    const readOnlyAllowed = this.session.state.outcome === "active" && (!supportsLiveReadConfig(this.adapter) || this.isBackendFallback());
    if (!hasModels && !readOnlyAllowed) return;
    const prevNorm = previous
      ? this.normalizeSelection({ model: previous.model, thinkingOption: previous.thinkingLevel })
      : {};
    const snapNorm = this.normalizeSelection({ model: snapshot.model, thinkingOption: snapshot.thinkingLevel });
    const modelChanged = snapNorm.model !== undefined && snapNorm.model !== prevNorm.model;
    // "off" and null both mean off/cleared.
    const level = (value: string | null | undefined) => (value === "off" ? null : value);
    const thinkingChanged =
      snapNorm.thinkingOption !== undefined && level(snapNorm.thinkingOption) !== level(prevNorm.thinkingOption);
    const rawThinkingCleared =
      !thinkingChanged &&
      snapshot.thinkingLevel !== undefined &&
      snapNorm.thinkingOption === undefined &&
      level(snapshot.thinkingLevel) !== level(previous?.thinkingLevel);
    const modeChanged = this.screenMode.transcriptChanged(previous, snapshot);
    if (!modelChanged && !thinkingChanged && !rawThinkingCleared && !modeChanged) return;
    const current = this.selection ?? { model: null, thinkingLevel: null, mode: this.initialMode ?? null };
    const nextModel = modelChanged && snapNorm.model !== undefined ? snapNorm.model : current.model;
    let nextThinking =
      thinkingChanged && snapNorm.thinkingOption !== undefined
        ? (level(snapNorm.thinkingOption) ?? null)
        : rawThinkingCleared
          ? (level(snapshot.thinkingLevel) ?? null)
          : current.thinkingLevel;
    if (this.isNonReasoningCatalogModel(nextModel)) {
      nextThinking = null;
    }
    const nextMode = modeChanged ? (snapshot.mode ?? null) : current.mode;
    if (snapshot.mode === null) this.initialMode = undefined;
    const next: Selection = {
      model: nextModel,
      thinkingLevel: nextThinking,
      mode: nextMode,
    };
    const clearingEmittedMode = Boolean(this.selection?.mode && next.mode === null);
    if ((!hasModels || !this.selection) && !next.model && !next.thinkingLevel && !next.mode && !clearingEmittedMode) {
      return;
    }
    this.resetSeed = null;
    this.resetSeedAuthoritative = false;
    this.selection = next;
    this.cache.observeRuntime(next.model, next.thinkingLevel);
    this.publish();
  }

  /** Announce the mode the terminal shows now (`null` = unknown). */
  private showScreenMode(mode: string | null): void {
    this.screenMode.record(mode, this.session.state.snapshot);
    if (mode === null) this.initialMode = undefined;
    this.selection = { ...(this.selection ?? { model: null, thinkingLevel: null }), mode };
    this.publish(true);
  }

  /** Also what a resume launched in place of a skipped mode. Before the first message only the screen names the mode. Paseo clears a thinking level that is left out, so the launch choice goes along. */
  adoptIdleScreenMode(mode: string): void {
    this.screenMode.record(mode, this.session.state.snapshot);
    this.selection = { ...(this.selection ?? { model: this.initialModel ?? null, thinkingLevel: this.initialThinkingOption ?? null }), mode };
    this.publish(false, undefined, { authoritative: this.publishedAuthoritative });
  }

  /** `session.configure`: answers the request exactly once, success only after the fresh config was announced. */
  async configure(requestId: string, changes: ProviderConfigChanges): Promise<void> {
    const session = this.session;
    const state = session.state;
    const request: PendingRequest = { answered: false };
    const fail = (message: string, code: string) => {
      if (request.answered) return;
      request.answered = true;
      session.deps.emit({ type: "request.failed", requestId, error: { message, code } });
    };
    const complete = () => {
      if (request.answered) return;
      request.answered = true;
      session.deps.emit({ type: "request.completed", requestId });
    };
    this.answers.set(request, fail);
    let reserved = false;
    let configuring = false;
    try {
      if (session.isAborted) return fail("The conversation was closed", "closed");
      const caps = configureCapabilitiesOf(this.adapter);
      const preCheck = validateConfigureChanges(changes, caps, switchableModes(this.adapter));
      if (preCheck) return fail(preCheck.message, preCheck.code);
      const mode = changes.mode ?? undefined;
      const text = mode === undefined ? MODEL_CHANGE_TEXT : MODE_CHANGE_TEXT;
      const throughTui = caps.transport === "tui-slash" || mode !== undefined;
      if (state.outcome !== "active") return fail(session.resume.parked ? PARKED_CHANGE_TEXT : text.readOnly, "read_only");
      if (!state.connected) return fail("The terminal backend and the bound native session are not reconciled; try again shortly", "disconnected");
      if (throughTui) {
        if (
          remoteHostOf(state.binding.terminalId) !== null ||
          (state.paneId !== null && remoteHostOf(state.paneId) !== null)
        ) {
          return fail(text.remote, "unsupported");
        }
        const paneCaps = session.deps.capabilities?.(state.paneId ?? undefined);
        if (!paneCaps || paneCaps.guardedWrite === "none") {
          return fail(text.unguarded, "unsupported");
        }
      }
      const overlayMessage = terminalOverlayBlockMessage(state.terminalOverlay);
      if (overlayMessage) return fail(overlayMessage, "not_written");
      if (state.admitting || state.tracker.activeTurn || state.pending) return fail(text.busy, "busy");
      const model = changes.model ?? undefined;
      const thinkingLevel = changes.thinkingOption ?? undefined;
      // Same reservation as a prompt: nothing else may start while the change is applied.
      state.admitting = true;
      reserved = true;
      const generation = state.generation;
      if (throughTui) {
        state.configuring = true;
        configuring = true;
        await session.live.drain();
        if (session.isAborted) return fail("The conversation was closed", "closed");
        if (!session.current(generation) || state.outcome !== "active" || !state.connected) {
          return fail("The conversation changed before the request; nothing was changed", state.outcome === "active" ? "disconnected" : "read_only");
        }
        const postDrainOverlay = terminalOverlayBlockMessage(state.terminalOverlay);
        if (postDrainOverlay) return fail(postDrainOverlay, "not_written");
        if (state.tracker.activeTurn || state.pending) {
          return fail(text.busy, "busy");
        }
      }
      const agent = await session.validateAgent();
      if (session.isAborted) return fail("The conversation was closed", "closed");
      if (!session.current(generation) || !agent || !state.connected) {
        return fail("The bound native agent is unavailable; nothing was changed", state.outcome === "active" ? "disconnected" : "read_only");
      }
      await session.live.readTranscript();
      if (!session.current(generation) || !state.connected) {
        return fail(session.isAborted ? "The conversation was closed" : "The conversation changed before the request; nothing was changed", session.isAborted ? "closed" : "disconnected");
      }
      const postValidateOverlay = terminalOverlayBlockMessage(state.terminalOverlay);
      if (postValidateOverlay) return fail(postValidateOverlay, "not_written");
      const verdict = evaluateBusyVerdict({
        trackerActive: Boolean(state.tracker.activeTurn),
        status: agent.agent_status,
        turnEvidence: this.adapter.turnEvidence,
        snapshot: state.snapshot,
        settledWorkingHead: state.settledWorkingHead,
        transcriptReadFailed: session.live.transcriptReadFailed,
      });
      if (verdict.kind !== "idle") {
        return fail(verdict.reason === "status_blocked" ? text.blocked : text.notIdle, "busy");
      }
      let target: ConfigureTarget | null;
      let ctx: ConfigureContext | undefined;
      if (throughTui) {
        const occupant = state.binding.occupant;
        const paneId = state.paneId;
        if (!occupant || !paneId || remoteHostOf(state.binding.terminalId) !== null || remoteHostOf(paneId) !== null) {
          return fail("The native process identity could not be validated", "disconnected");
        }
        const postPaneCaps = session.deps.capabilities?.(paneId);
        if (!postPaneCaps || postPaneCaps.guardedWrite === "none") {
          return fail(text.unguarded, "unsupported");
        }
        target = { pid: occupant.pid, ref: state.binding.sessionRef, instanceId: occupant.instanceId };
        if (mode === undefined) await this.ensureCatalogLoaded();
        if (session.isAborted) return fail("The conversation was closed", "closed");
        const catalogModelIds = this.cache.catalog().models.map((entry) => entry.id).filter((id) => id !== NATIVE_DEFAULT_MODEL);
        ctx = {
          paneId,
          terminalId: state.binding.terminalId,
          agentKind: agent.agent ?? null,
          ...(state.process ? { pane: { paneId, terminalId: state.binding.terminalId, process: state.process } } : {}),
          request: session.deps.request,
          ...(session.deps.capabilities ? { capabilities: session.deps.capabilities } : {}),
          models: this.models() ?? [],
          catalogModelIds,
          currentSelection: {
            model: this.selection?.model ?? this.initialModel ?? null,
            thinkingLevel: this.selection?.thinkingLevel ?? this.initialThinkingOption ?? null,
          },
          snapshot: state.snapshot,
          readTranscript: async () => { await session.live.readTranscript(); return state.snapshot; },
          ...(session.deps.host ? { host: session.deps.host } : {}),
          cwd: state.binding.cwd,
          ...(session.deps.promptSettleMs !== undefined ? { promptSettleMs: session.deps.promptSettleMs } : {}),
          ...(session.deps.configureTimeoutMs !== undefined ? { configureTimeoutMs: session.deps.configureTimeoutMs } : {}),
          ...(session.deps.configurePollMs !== undefined ? { configurePollMs: session.deps.configurePollMs } : {}),
          now: () => session.now(),
        };
      } else {
        target = this.target();
        if (!target) return fail("The native process identity could not be validated", "disconnected");
      }
      if (mode !== undefined && ctx && this.adapter.switchMode) {
        const switched = await this.adapter.switchMode(target, mode, session.signal, ctx);
        if (session.isAborted) return fail("The conversation was closed", "closed");
        if ("overlayReason" in switched) applyTerminalOverlayFromRejection(session, { reason: switched.overlayReason });
        return settleModeSwitch(switched, { show: (shown) => this.showScreenMode(shown), complete, fail });
      }
      if (model === undefined && thinkingLevel === undefined) { complete(); return; }
      const preConfigureEmittedKey = this.emittedKey;
      const result = await this.adapter.configure!(
        target,
        { ...(model !== undefined ? { model } : {}), ...(thinkingLevel !== undefined ? { thinkingLevel } : {}) },
        session.signal,
        ctx,
      );
      if (session.isAborted) return fail("The conversation was closed", "closed");
      if (result.type === "configured") {
        if (result.config.models.length > 0) this.cache.update(result.config, { live: true });
        this.adopt(result.config);
        this.publish(this.emittedKey === preConfigureEmittedKey, undefined, { authoritative: true });
        complete();
        session.publishSnapshotTelemetry(state.snapshot);
      } else if (result.type === "rejected") {
        if (result.overlayReason) applyTerminalOverlayFromRejection(session, { reason: result.overlayReason });
        fail(result.message, result.code);
      } else {
        // Settle the request first, then reconcile best-effort. Only an unknown outcome may say the change was applied:
        // an agent that reported its own refusal did not apply it.
        if (result.refused) {
          fail(result.message, "rejected_by_agent");
        } else {
          const suffix =
            caps.transport === "tui-slash"
              ? "The change may have been applied; check the terminal."
              : "The change may have been applied; check the agent.";
          fail(`${result.message} ${suffix}`, "uncertain");
        }
        if (result.overlayReason) applyTerminalOverlayFromRejection(session, { reason: result.overlayReason });
        if (supportsLiveReadConfig(this.adapter)) {
          const fresh = await this.read(READ_TIMEOUT_MS);
          if (fresh) { this.adopt(fresh); this.publish(false, undefined, { authoritative: true }); }
        } else {
          await session.live.readTranscript().catch(() => undefined);
        }
      }
    } catch (error) {
      if (error instanceof InputValidationFreezeError && !session.isAborted && state.outcome === "active") {
        session.freeze(error.title, error.message, { reason: error.reason });
        fail(error.message, "read_only");
        return;
      }
      fail(session.isAborted ? "The conversation was closed" : error instanceof Error ? error.message : String(error),
        session.isAborted ? "closed" : "failed");
    } finally {
      if (configuring) state.configuring = false;
      if (reserved) state.admitting = false;
      this.answers.delete(request);
    }
  }

  /** Session close: every request still waiting is answered once. */
  close(): void {
    for (const [request, fail] of this.answers) if (!request.answered) fail("The conversation was closed", "closed");
  }
}
