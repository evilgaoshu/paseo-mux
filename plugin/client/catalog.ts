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

/** How long a model list read from Paseo is trusted; a daemon restart can drop entries without an event we see. */
const KNOWN_TTL_MS = 30_000;

/**
 * Paseo caches each provider's model catalog and only re-reads it on a refresh. A live Mux session
 * may report a model or thinking level that is not yet in Paseo's cached catalog (for example after
 * a plugin reload, a daemon restart, on a custom/proxy model, or when the user switches models in the
 * terminal). Paseo then hides the thinking selector. When a live `mux-*` chat reports an active model
 * or thinking level the catalog lacks, refresh that provider so the built-in selectors display it.
 *
 * The app keeps this follower across daemon restarts, while the models Mux observed live only in the
 * daemon's memory. So `watch` checks its chat again whenever Paseo announces a changed model list.
 */
export function createCatalogFollower(paseo: Paseo, options: { now?: () => number; minIntervalMs?: number } = {}) {
  const now = options.now ?? Date.now;
  const minIntervalMs = options.minIntervalMs ?? 60_000;
  const known = new Map<string, { readonly models: readonly CatalogModelSummary[]; readonly readAt: number }>();
  const lastRefreshByTarget = new Map<string, number>();
  const queues = new Map<string, Promise<void>>();
  const watched = new Set<ObservedAgent>();
  let unsubscribe: (() => void) | null = null;
  let recheckQueued = false;

  const list = async (provider: string): Promise<readonly CatalogModelSummary[]> =>
    ((await paseo.providers.listModels(provider)).models ?? []) as readonly CatalogModelSummary[];

  const check = async (provider: string, rawModel: string, thinking: string | null): Promise<void> => {
    const cached = known.get(provider);
    const fresh = cached && now() - cached.readAt < KNOWN_TTL_MS ? cached.models : null;
    if (fresh && catalogSatisfies(fresh, rawModel, thinking)) return;

    const targetKey = `${provider}\0${rawModel}\0${thinking ?? ""}`;
    try {
      let models = fresh ?? (await list(provider));
      if (
        !catalogSatisfies(models, rawModel, thinking) &&
        now() - (lastRefreshByTarget.get(targetKey) ?? -Infinity) >= minIntervalMs
      ) {
        lastRefreshByTarget.set(targetKey, now());
        await paseo.providers.refresh({ providers: [provider] });
        models = await list(provider);
      }
      known.set(provider, { models, readAt: now() });
    } catch {
      // Best effort: the built-in picker keeps showing its current value until the next refresh.
    }
  };

  /** One check at a time per provider, so chats on different models each get theirs. */
  const observe = (agent: ObservedAgent): Promise<void> => {
    const { provider } = agent;
    const rawModel = agent.runtimeInfo?.model?.trim() ?? "";
    if (!provider.startsWith("mux-") || !rawModel || rawModel === NATIVE_DEFAULT_MODEL) return Promise.resolve();
    const thinking = normalizeThinking(agent.runtimeInfo?.thinkingOptionId);
    const next = (queues.get(provider) ?? Promise.resolve()).then(() => check(provider, rawModel, thinking));
    queues.set(provider, next);
    return next;
  };

  const onCatalogChanged = (): void => {
    known.clear();
    // One refresh can announce several changes; checks still queued read the list after all of them.
    if (recheckQueued) return;
    recheckQueued = true;
    void Promise.all(queues.values()).then(() => {
      recheckQueued = false;
      for (const agent of watched) void observe(agent);
    });
  };

  /** Check `agent` now and after every model list change, until the returned cleanup runs. */
  const watch = (agent: ObservedAgent): (() => void) => {
    watched.add(agent);
    if (!unsubscribe) {
      try {
        unsubscribe = paseo.providers.subscribe(onCatalogChanged);
      } catch {
        // Without the event, the next mount or foreground still checks.
      }
    }
    void observe(agent);
    return () => {
      watched.delete(agent);
      if (watched.size > 0) return;
      unsubscribe?.();
      unsubscribe = null;
    };
  };

  return { observe, watch };
}
