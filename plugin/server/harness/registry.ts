import type { HarnessAdapter } from "./types.js";
import { piAdapter } from "./pi/adapter.js";
import { claudeAdapter } from "./claude/adapter.js";
import { codexAdapter } from "./codex/adapter.js";
import { agyAdapter } from "./agy/adapter.js";
import { genericAdapter } from "./generic/adapter.js";

export { createResolver, adapterAcceptsKind, type AdapterResolver } from "./resolve.js";

/** Dedicated adapters win for their backend agent kinds; the generic adapter is the single `"any"` fallback (resolve.ts). */
export const harnesses: readonly HarnessAdapter[] = [piAdapter, claudeAdapter, codexAdapter, agyAdapter, genericAdapter];

export const harnessById: Readonly<Record<string, HarnessAdapter>> = Object.fromEntries(
  harnesses.map((adapter) => [adapter.id, adapter]),
);

export function getHarness(id: string): HarnessAdapter | undefined {
  return harnessById[id];
}
