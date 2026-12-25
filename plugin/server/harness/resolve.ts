import type { HarnessAdapter } from "./types.js";

/**
 * Adapter routing (F3): the adapter id (persistence owner) is kept apart from the backend
 * `agent` kind and the backend integration. `select` is for NEW work (discovery, muxBind,
 * overview rows without a chat, restart); a kind no adapter claims gets none, so its pane is
 * only ever a terminal. `adapterAcceptsKind` is for validating an EXISTING binding; process
 * identity still guards against replacement.
 */
export interface AdapterResolver {
  /** Adapter for new work on a pane of the backend `agent` kind `kind`, or `null` when no adapter claims it. */
  select(kind: string | null | undefined): HarnessAdapter | null;
  byId(id: string): HarnessAdapter | undefined;
  readonly all?: readonly HarnessAdapter[];
}

export function createResolver(adapters: readonly HarnessAdapter[]): AdapterResolver {
  const byId = new Map<string, HarnessAdapter>();
  const byKind = new Map<string, HarnessAdapter>();
  for (const adapter of adapters) {
    const known = byId.get(adapter.id);
    if (known) throw new Error(`Two harness adapters share the id "${adapter.id}".`);
    byId.set(adapter.id, adapter);
    for (const kind of adapter.nativeKinds) {
      const owner = byKind.get(kind);
      if (owner) throw new Error(`Two harness adapters claim agent kind "${kind}": ${owner.id} and ${adapter.id}.`);
      byKind.set(kind, adapter);
    }
  }
  return {
    all: [...byId.values()],
    select(kind) {
      return (kind == null ? undefined : byKind.get(kind)) ?? null;
    },
    byId(id) {
      return byId.get(id);
    },
  };
}

/** Live validation of an EXISTING binding: the kinds the adapter claims. */
export function adapterAcceptsKind(adapter: HarnessAdapter | null | undefined, kind: string | null | undefined): boolean {
  if (!adapter) return false;
  return kind != null && adapter.nativeKinds.includes(kind);
}
