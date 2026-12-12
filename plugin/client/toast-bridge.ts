export type ToastBridgeVariant = "default" | "info" | "success" | "warning" | "error";

/** Minimal structural subset of `@getpaseo/plugin/client/ui`'s `ToastApi` (kept React/RN-free for server typecheck). */
export interface ToastBridgeApi {
  show(message: string, options?: { variant?: ToastBridgeVariant; durationMs?: number }): void;
  error(message: string): void;
}

/**
 * Active `ToastApi` handles registered by mounted React surfaces (`MuxSidebarItem`, `MuxOverviewScreen`,
 * `MuxHomePill`, `MuxSettings`), ordered by mount recency so non-React callbacks (global actions,
 * Command Center items, slash commands) can surface toasts when the host omits `toast` from command contexts.
 */
const activeToasts: Array<{ readonly id: symbol; readonly toast: ToastBridgeApi }> = [];

/** Registers a `ToastApi` handle for non-React plugin callbacks; returns an idempotent unregister cleanup. */
export function registerToastApi(toast: ToastBridgeApi | null | undefined): () => void {
  if (!toast || typeof toast.show !== "function" || typeof toast.error !== "function") {
    return () => {};
  }
  const id = Symbol("mux-toast");
  activeToasts.push({ id, toast });
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    const index = activeToasts.findIndex((entry) => entry.id === id);
    if (index !== -1) activeToasts.splice(index, 1);
  };
}

/** Returns the most recently registered active `ToastApi`, or `null` when no React surface is mounted. */
export function getRegisteredToast(): ToastBridgeApi | null {
  const latest = activeToasts[activeToasts.length - 1];
  return latest ? latest.toast : null;
}

/** Clears all registered toast handles (for unit tests). */
export function resetToastBridge(): void {
  activeToasts.length = 0;
}
