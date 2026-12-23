import type { PluginClientContext } from "@getpaseo/plugin/client";
import { NATIVE_DEFAULT_MODEL } from "../shared/model.js";

type Paseo = PluginClientContext["paseo"];

export interface LaunchThinkingOption {
  readonly id: string;
  readonly label: string;
  readonly isDefault?: boolean;
}

export interface LaunchModelOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly isDefault?: boolean;
  readonly thinkingOptions: readonly LaunchThinkingOption[];
  readonly defaultThinkingOptionId?: string;
}

export interface LaunchModeOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly isUnattended?: boolean;
}

export interface LaunchCatalog {
  readonly models: readonly LaunchModelOption[];
  readonly modes: readonly LaunchModeOption[];
  readonly defaultModeId: string | null;
}

export interface LaunchConfigOverride {
  readonly model?: string;
  readonly thinkingOptionId?: string;
  readonly modeId?: string;
}

export interface ResolvedLaunchSelection {
  readonly activeModel: LaunchModelOption | null;
  readonly thinkingOptions: readonly LaunchThinkingOption[];
  readonly activeThinkingId: string | null;
  readonly activeMode: LaunchModeOption | null;
}

export const EMPTY_LAUNCH_CATALOG: LaunchCatalog = { models: [], modes: [], defaultModeId: null };

interface RawOption { readonly id?: unknown; readonly label?: unknown; readonly description?: unknown; readonly isDefault?: unknown; readonly isSelectable?: unknown; readonly isUnattended?: unknown; readonly thinkingOptions?: readonly RawOption[]; readonly defaultThinkingOptionId?: unknown; }
interface RawSnapshotEntry { readonly provider?: unknown; readonly models?: readonly RawOption[]; readonly modes?: readonly RawOption[]; readonly defaultModeId?: unknown; }

const nonEmpty = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);

function normalizeThinkingOptions(raw: readonly RawOption[] | undefined): LaunchThinkingOption[] {
  if (!Array.isArray(raw)) return [];
  const out: LaunchThinkingOption[] = [];
  const seen = new Set<string>();
  for (const opt of raw) {
    if (!opt || typeof opt !== "object") continue;
    const id = nonEmpty(opt.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label: nonEmpty(opt.label) ?? id, ...(opt.isDefault === true ? { isDefault: true } : {}) });
  }
  return out;
}

function normalizeModels(raw: readonly RawOption[] | undefined): LaunchModelOption[] {
  if (!Array.isArray(raw)) return [];
  const out: LaunchModelOption[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object" || item.isSelectable === false) continue;
    const id = nonEmpty(item.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const description = nonEmpty(item.description);
    const defaultThinkingOptionId = nonEmpty(item.defaultThinkingOptionId);
    out.push({
      id,
      label: nonEmpty(item.label) ?? id,
      ...(description ? { description } : {}),
      ...(item.isDefault === true ? { isDefault: true } : {}),
      thinkingOptions: normalizeThinkingOptions(item.thinkingOptions),
      ...(defaultThinkingOptionId ? { defaultThinkingOptionId } : {}),
    });
  }
  return out;
}

function normalizeModes(raw: readonly RawOption[] | undefined): LaunchModeOption[] {
  if (!Array.isArray(raw)) return [];
  const out: LaunchModeOption[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const id = nonEmpty(item.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const description = nonEmpty(item.description);
    out.push({
      id,
      label: nonEmpty(item.label) ?? id,
      ...(description ? { description } : {}),
      ...(item.isUnattended === true ? { isUnattended: true } : {}),
    });
  }
  return out;
}

/** True when the catalog holds only the unpopulated `native-default` placeholder without thinking options. */
export function isOnlyUnpopulatedFallback(models: readonly LaunchModelOption[]): boolean {
  return models.length === 1 && models[0]!.id === NATIVE_DEFAULT_MODEL && models[0]!.thinkingOptions.length === 0;
}

/** True when `paseo` exposes provider model/mode discovery APIs. */
export function supportsProviderCatalog(paseo: Paseo | null | undefined): boolean {
  const providers = paseo?.providers;
  return Boolean(
    providers &&
      (typeof providers.listModels === "function" ||
        typeof providers.snapshot === "function" ||
        typeof providers.listModes === "function"),
  );
}

/** Load models, thinking options, and permission modes for `provider` from Paseo's daemon. */
export async function loadLaunchCatalog(paseo: Paseo, provider: string, cwd?: string): Promise<LaunchCatalog> {
  const providers = paseo.providers;
  if (!providers) return EMPTY_LAUNCH_CATALOG;
  const listOptions = cwd ? { cwd } : undefined;

  const [modelsResult, snapshotResult] = await Promise.allSettled([
    typeof providers.listModels === "function" ? providers.listModels(provider, listOptions) : Promise.resolve(null),
    typeof providers.snapshot === "function" ? providers.snapshot(listOptions) : Promise.resolve(null),
  ]);

  const snapshotEntries =
    snapshotResult.status === "fulfilled" && Array.isArray(snapshotResult.value?.entries)
      ? (snapshotResult.value.entries as readonly RawSnapshotEntry[])
      : [];
  const snapshotEntry = snapshotEntries.find((entry) => entry?.provider === provider) ?? null;

  const listedModels =
    modelsResult.status === "fulfilled"
      ? normalizeModels(modelsResult.value?.models as readonly RawOption[] | undefined)
      : [];
  const snapshotModels = normalizeModels(snapshotEntry?.models);
  const models =
    listedModels.length > 0 &&
    !(isOnlyUnpopulatedFallback(listedModels) && snapshotModels.length > 0 && !isOnlyUnpopulatedFallback(snapshotModels))
      ? listedModels
      : snapshotModels;

  let modes = normalizeModes(snapshotEntry?.modes);
  let defaultModeId = nonEmpty(snapshotEntry?.defaultModeId) ?? null;

  if (modes.length === 0 && typeof providers.listModes === "function") {
    try {
      const modesResponse = await providers.listModes(provider, listOptions);
      modes = normalizeModes(modesResponse?.modes as readonly RawOption[] | undefined);
      defaultModeId = null;
    } catch {
      // Best-effort fallback; missing modes simply hide the Mode section.
    }
  }
  if (defaultModeId && !modes.some((mode) => mode.id === defaultModeId)) defaultModeId = null;

  if (models.length === 0 && modes.length === 0 && modelsResult.status === "rejected" && snapshotResult.status === "rejected") {
    throw modelsResult.reason;
  }
  return { models, modes, defaultModeId };
}

/** Resolve active model, thinking level, and permission mode from a catalog and user overrides. */
export function resolveLaunchSelection(catalog: LaunchCatalog, override?: LaunchConfigOverride): ResolvedLaunchSelection {
  const activeModel =
    (override?.model ? catalog.models.find((model) => model.id === override.model) : undefined) ??
    catalog.models.find((model) => model.isDefault) ??
    catalog.models[0] ??
    null;

  const thinkingOptions = activeModel?.thinkingOptions ?? [];
  let activeThinkingId: string | null = null;
  if (thinkingOptions.length > 0) {
    if (override?.thinkingOptionId && thinkingOptions.some((opt) => opt.id === override.thinkingOptionId)) {
      activeThinkingId = override.thinkingOptionId;
    } else if (activeModel?.defaultThinkingOptionId && thinkingOptions.some((opt) => opt.id === activeModel.defaultThinkingOptionId)) {
      activeThinkingId = activeModel.defaultThinkingOptionId;
    } else {
      activeThinkingId = thinkingOptions.find((opt) => opt.isDefault)?.id ?? thinkingOptions[0]!.id;
    }
  }

  let activeMode: LaunchModeOption | null = null;
  if (catalog.modes.length > 0) {
    if (override?.modeId) activeMode = catalog.modes.find((mode) => mode.id === override.modeId) ?? null;
    if (!activeMode && catalog.defaultModeId) activeMode = catalog.modes.find((mode) => mode.id === catalog.defaultModeId) ?? null;
  }
  return { activeModel, thinkingOptions, activeThinkingId, activeMode };
}

export function matchesModelFilter(model: LaunchModelOption, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [model.label, model.id, model.description ?? ""].some((field) => field.toLowerCase().includes(needle));
}
