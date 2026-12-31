import type { PluginServerContext } from "@getpaseo/plugin/server";
import { muxPendingSteersRpc, muxPendingSteersSub } from "../shared/pending-steers.js";
import type { PendingSteerStore } from "./pending-steers.js";
import { callerCanReadChat, CHAT_ACCESS_REFUSAL } from "./rpc-support.js";

/** Waits before a subscription's further access checks. When all fail, the next queue change starts over. */
export const STEERS_ACCESS_RETRY_MS: readonly number[] = [1_000, 5_000, 30_000];

/** `mux.steers.get` and `.subscribe`: queued message text, only for a caller who can open the chat. */
export function registerPendingSteersRpcs(
  server: Pick<PluginServerContext, "handle">,
  store: PendingSteerStore,
  isStopped: () => boolean,
): () => void {
  const subscriptions = new Set<() => void>();

  server.handle(muxPendingSteersRpc, async ({ agentId }, { paseo }) => {
    if (!(await callerCanReadChat(paseo, agentId))) throw new Error(CHAT_ACCESS_REFUSAL);
    return store.get(agentId);
  });

  // Returns `void` at once, so Paseo acknowledges and keeps the subscription open until `context.signal` aborts.
  server.handle(muxPendingSteersSub, ({ agentId }, context) => {
    if (isStopped() || context.signal.aborted) return;
    let closed = false;
    let changed = true;
    let sending = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const gone = () => closed || isStopped() || context.signal.aborted;

    const mayPush = async (): Promise<boolean> => {
      for (const delay of [0, ...STEERS_ACCESS_RETRY_MS]) {
        if (delay > 0) await new Promise<void>((resolve) => { retryTimer = setTimeout(resolve, delay); });
        if (gone()) return false;
        if (await callerCanReadChat(context.paseo, agentId)) return !gone();
      }
      return false;
    };
    // Asks before every push: Paseo keeps a plugin subscription open when the account's projects are narrowed.
    const send = async (): Promise<void> => {
      if (sending) return;
      sending = true;
      while (changed && !gone() && (await mayPush())) {
        // The snapshot is read after the check, so it holds every change made while checking.
        changed = false;
        await context.push(store.get(agentId)).catch(() => {});
      }
      sending = false;
    };

    const unsubscribe = store.subscribe(agentId, () => {
      changed = true;
      void send();
    });
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearTimeout(retryTimer);
      subscriptions.delete(cleanup);
      unsubscribe();
    };
    subscriptions.add(cleanup);
    context.signal.addEventListener("abort", cleanup, { once: true });
    void send();
  });

  return () => {
    for (const cleanup of [...subscriptions]) cleanup();
  };
}
