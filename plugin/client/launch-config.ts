import type { PluginClientContext } from "@getpaseo/plugin/client";
import { NATIVE_DEFAULT_MODEL } from "../shared/model.js";

type Paseo = PluginClientContext["paseo"];

export interface LaunchThinkingOption {
  readonly id: string;
  readonly label: string;
}

export interface LaunchModelOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly thinkingOptions: readonly LaunchThinkingOption[];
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
}

/** What the user explicitly picked. A missing field is not sent, so the agent's own configuration decides. */
export interface LaunchPicks {
  readonly model?: string;
  readonly thinkingOptionId?: string;
  readonly modeId?: string;
}

export interface ResolvedLaunchPicks {
  /** The picked model, or null for the agent's configured default. */
  readonly model: LaunchModelOption | null;
  /** Thinking levels of the picked model, or of the catalog's `native-default` entry when none is picked. */
  readonly thinkingOptions: readonly LaunchThinkingOption[];
  readonly thinking: LaunchThinkingOption | null;
  readonly mode: LaunchModeOption | null;
}

export const EMPTY_LAUNCH_CATALOG: LaunchCatalog = { models: [], modes: [] };

interface RawOption { readonly id?: unknown; readonly label?: unknown; readonly description?: unknown; readonly isSelectable?: unknown; readonly isUnattended?: unknown; readonly thinkingOptions?: readonly RawOption[]; }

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
    out.push({ id, label: nonEmpty(opt.label) ?? id });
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
    out.push({
      id,
      label: nonEmpty(item.label) ?? id,
      ...(description ? { description } : {}),
      thinkingOptions: normalizeThinkingOptions(item.thinkingOptions),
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

/** Models the user can pick; `native-default` is what "nothing picked" already means. */
export function selectableModels(catalog: LaunchCatalog): readonly LaunchModelOption[] {
  return catalog.models.filter((model) => model.id !== NATIVE_DEFAULT_MODEL);
}

/** True when `paseo` exposes provider model/mode discovery APIs. */
export function supportsProviderCatalog(paseo: Paseo | null | undefined): boolean {
  const providers = paseo?.providers;
  return Boolean(providers && (typeof providers.listModels === "function" || typeof providers.listModes === "function"));
}

/**
 * Load `provider`'s models and permission modes. This can run the agent's CLI, which may go online, so call it only
 * on an explicit user action for that provider. `providers.snapshot` is not used: it warms up every other provider too.
 */
export async function loadLaunchCatalog(paseo: Paseo, provider: string, cwd?: string): Promise<LaunchCatalog> {
  const providers = paseo.providers;
  if (!providers) return EMPTY_LAUNCH_CATALOG;
  const listOptions = cwd ? { cwd } : undefined;
  const [models, modes] = await Promise.allSettled([
    typeof providers.listModels === "function" ? providers.listModels(provider, listOptions) : Promise.resolve(null),
    typeof providers.listModes === "function" ? providers.listModes(provider, listOptions) : Promise.resolve(null),
  ]);
  if (models.status === "rejected" && modes.status === "rejected") throw models.reason;
  return {
    models: models.status === "fulfilled" ? normalizeModels(models.value?.models as readonly RawOption[] | undefined) : [],
    modes: modes.status === "fulfilled" ? normalizeModes(modes.value?.modes as readonly RawOption[] | undefined) : [],
  };
}

export function resolveLaunchPicks(catalog: LaunchCatalog, picks: LaunchPicks): ResolvedLaunchPicks {
  const model = catalog.models.find((candidate) => candidate.id === picks.model) ?? null;
  const thinkingOptions =
    (model ?? catalog.models.find((candidate) => candidate.id === NATIVE_DEFAULT_MODEL))?.thinkingOptions ?? [];
  return {
    model,
    thinkingOptions,
    thinking: thinkingOptions.find((option) => option.id === picks.thinkingOptionId) ?? null,
    mode: catalog.modes.find((mode) => mode.id === picks.modeId) ?? null,
  };
}

/** Change the picked model (`null` = configured default) and drop a thinking level the new model does not offer. */
export function pickModel(catalog: LaunchCatalog, picks: LaunchPicks, modelId: string | null): LaunchPicks {
  const { model: _model, thinkingOptionId, ...rest } = picks;
  const next: LaunchPicks = { ...rest, ...(modelId ? { model: modelId } : {}) };
  const offered = resolveLaunchPicks(catalog, next).thinkingOptions.some((option) => option.id === thinkingOptionId);
  return offered ? { ...next, thinkingOptionId: thinkingOptionId! } : next;
}

export function matchesModelFilter(model: LaunchModelOption, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [model.label, model.id, model.description ?? ""].some((field) => field.toLowerCase().includes(needle));
}
