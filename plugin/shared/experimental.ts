import type { BackendKind } from "./rpc.js";

/** Compact display tag for experimental backends and features. */
export const EXPERIMENTAL_TAG = "Experimental";

/** True for terminal backends currently marked Experimental (display-only; IDs and runtime behavior are unchanged). */
export function isExperimentalBackend(backend: BackendKind | null | undefined): boolean {
  return backend === "rex";
}

/** Base backend name without experimental or availability qualifiers. */
export function baseBackendName(backend: BackendKind): string {
  if (backend === "herdr-core") return "herdr-core";
  if (backend === "rex") return "Rex";
  return "tmux";
}

/**
 * Format a launch-backend choice label for select controls and chips:
 * - available: `"herdr-core"`, `"Rex (Experimental)"`, `"tmux"`
 * - unavailable: `"herdr-core (unavailable)"`, `"Rex (Experimental, unavailable)"`, `"tmux (unavailable)"`
 */
export function formatBackendChoiceLabel(
  backend: BackendKind,
  options?: { readonly unavailable?: boolean },
): string {
  const base = baseBackendName(backend);
  const qualifiers: string[] = [];
  if (isExperimentalBackend(backend)) qualifiers.push(EXPERIMENTAL_TAG);
  if (options?.unavailable) qualifiers.push("unavailable");
  return qualifiers.length > 0 ? `${base} (${qualifiers.join(", ")})` : base;
}
