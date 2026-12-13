import type { PluginClientContext } from "@getpaseo/plugin/client";
import { NATIVE_DEFAULT_MODEL } from "../shared/model.js";

type Paseo = PluginClientContext["paseo"];

interface ObservedAgent {
  provider: string;
  runtimeInfo?: {
    model?: string | null;
    thinkingOptionId?: string | null;
  } | null;
}

interface CatalogModelSummary {
  readonly id: string;
  readonly aliases?: readonly string[];
  readonly thinkingOptions?: ReadonlyArray<{ readonly id: string }>;
}

function normalizeThinking(value: string | null | undefined): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed || trimmed.toLowerCase() === "off") return null;
  return trimmed;
}

function catalogSatisfies(
  models: readonly CatalogModelSummary[],
  modelId: string,
  thinkingOptionId: string | null,
): boolean {
  const matched = models.find((entry) => entry.id === modelId || Boolean(entry.aliases?.includes(modelId)));
  if (!matched) return false;
  if (!thinkingOptionId) return true;
  return Boolean(matched.thinkingOptions?.some((option) => option.id === thinkingOptionId));
}

/**
 * Paseo caches each provider's model catalog and only re-reads it on a refresh. A live Mux session
 * may report a model or thinking level that is not yet in Paseo's cached catalog (for example after
 * a plugin reload, on a custom/proxy model, or when the user switches models in the terminal).
 * When a live `mux-*` chat reports an active model or thinking level the cached catalog lacks,
 * refresh that provider so Paseo's built-in composer model and thinking selectors display it.
 */
export function createCatalogFollower(paseo: Paseo, options: { now?: () => number; minIntervalMs?: number } = {}) {
  const now = options.now ?? Date.now;
  const minIntervalMs = options.minIntervalMs ?? 60_000;
  const known = new Map<string, readonly CatalogModelSummary[]>();
  const lastRefreshByTarget = new Map<string, number>();
  const busy = new Set<string>();

  const list = async (provider: string): Promise<readonly CatalogModelSummary[]> =>
    ((await paseo.providers.listModels(provider)).models ?? []) as readonly CatalogModelSummary[];

  return async function observe(agent: ObservedAgent): Promise<void> {
    const { provider } = agent;
    const rawModel = agent.runtimeInfo?.model?.trim() ?? "";
    if (!provider.startsWith("mux-") || !rawModel || rawModel === NATIVE_DEFAULT_MODEL || busy.has(provider)) {
      return;
    }
    const thinking = normalizeThinking(agent.runtimeInfo?.thinkingOptionId);
    const cached = known.get(provider);
    if (cached && catalogSatisfies(cached, rawModel, thinking)) return;

    const targetKey = `${provider}\0${rawModel}\0${thinking ?? ""}`;
    busy.add(provider);
    try {
      let models = cached ?? (await list(provider));
      if (
        !catalogSatisfies(models, rawModel, thinking) &&
        now() - (lastRefreshByTarget.get(targetKey) ?? -Infinity) >= minIntervalMs
      ) {
        lastRefreshByTarget.set(targetKey, now());
        await paseo.providers.refresh({ providers: [provider] });
        models = await list(provider);
      }
      known.set(provider, models);
    } catch {
      // Best effort: the built-in picker keeps showing its current value until the next refresh.
    } finally {
      busy.delete(provider);
    }
  };
}
