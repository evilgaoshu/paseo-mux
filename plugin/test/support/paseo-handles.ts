import type { PaseoSessionApi } from "../../server/host.js";

/** What Paseo 0.23.0 says once a handler's `context.paseo` is used after the handler returned. */
export const CALL_SCOPE_ENDED = "Caller-scoped context.paseo cannot be used after its handler returned";

/** A `context.paseo` as Paseo 0.23.0 hands it out: every call throws once `dispose()` ran. */
export function callScopedPaseo(inner: PaseoSessionApi): { paseo: PaseoSessionApi; dispose(): void } {
  let disposed = false;
  const check = async (): Promise<void> => {
    if (disposed) throw new Error(CALL_SCOPE_ENDED);
  };
  const list = inner.agents.list;
  const paseo: PaseoSessionApi = {
    agents: {
      ref: (id) => {
        const handle = inner.agents.ref(id);
        return {
          respondToPermission: async (options) => {
            await check();
            await handle.respondToPermission(options);
          },
          ...(handle.refresh ? { refresh: async () => { await check(); return handle.refresh!(); } } : {}),
          ...(handle.setMetadata ? { setMetadata: async (patch) => { await check(); await handle.setMetadata!(patch); } } : {}),
        };
      },
      ...(list ? { list: (async (...args: Parameters<typeof list>) => { await check(); return list(...args); }) as typeof list } : {}),
    },
  };
  return { paseo, dispose: () => { disposed = true; } };
}

/** `agents.list` of a Paseo with no chats: with it, the check for other owners of a pane runs and finds none. */
export const noChats = (async () => ({
  entries: [],
  pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
})) as unknown as NonNullable<PaseoSessionApi["agents"]["list"]>;

/**
 * A Paseo with no chats that reports every agent archived: what in-place `/clear` needs to reuse a pane on the first
 * message. The archive is old, so a draft probe does not start the eager reset.
 */
export function paseoWithoutChats(): PaseoSessionApi {
  return {
    agents: {
      ref: (id) => ({
        respondToPermission: async () => {},
        refresh: async () => ({ agent: { id, archivedAt: "2026-01-01T00:00:00Z" } }),
      }),
      list: noChats,
    },
  };
}
