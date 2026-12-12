import type { HarnessAdapter } from "./types.js";
import type { AgentCliVersionTarget } from "../cli-versions.js";
import { piAdapter } from "./pi/adapter.js";
import { claudeAdapter } from "./claude/adapter.js";
import { codexAdapter } from "./codex/adapter.js";
import { agyAdapter } from "./agy/adapter.js";
import { genericAdapter } from "./generic/adapter.js";
import {
  createAgentProbeTable,
  registerDefaultAgentProbes,
  type AgentProbeTable,
  type AgentProcessProbe,
} from "../backend/agent-probes.js";

export { createResolver, adapterAcceptsKind, type AdapterResolver } from "./resolve.js";

/** Dedicated adapters win for their backend agent kinds; the generic adapter is the single `"any"` fallback (resolve.ts). */
export const harnesses: readonly HarnessAdapter[] = [piAdapter, claudeAdapter, codexAdapter, agyAdapter, genericAdapter];

export const harnessById: Readonly<Record<string, HarnessAdapter>> = Object.fromEntries(
  harnesses.map((adapter) => [adapter.id, adapter]),
);

export function getHarness(id: string): HarnessAdapter | undefined {
  return harnessById[id];
}

/** Derive allowlisted agent CLI version probe targets from registered adapters declaring `cliVersion`. */
export function buildAgentCliVersionTargets(adapters: readonly HarnessAdapter[] = harnesses): AgentCliVersionTarget[] {
  const targets: AgentCliVersionTarget[] = [];
  for (const adapter of adapters) {
    if (!adapter.cliVersion) continue;
    targets.push({
      id: adapter.id,
      command: adapter.cliVersion.command,
      args: adapter.cliVersion.args,
      ...(adapter.cliVersion.fallbackArgs ? { fallbackArgs: adapter.cliVersion.fallbackArgs } : {}),
    });
  }
  return targets;
}

/** Default agent CLI version targets derived from the built-in harness registry. */
export const defaultAgentCliVersionTargets: readonly AgentCliVersionTarget[] = buildAgentCliVersionTargets(harnesses);

/** Derive verified agent CLI baselines from registered adapters declaring `cliVersion.verifiedBaseline`. */
export function buildAgentCliBaselines(adapters: readonly HarnessAdapter[] = harnesses): Record<string, string> {
  const baselines: Record<string, string> = {};
  for (const adapter of adapters) {
    const baseline = adapter.cliVersion?.verifiedBaseline?.trim();
    if (!baseline) continue;
    baselines[adapter.id] = baseline;
  }
  return baselines;
}

/** Default verified agent CLI baselines derived from the built-in harness registry. */
export const defaultAgentCliBaselines: Readonly<Record<string, string>> = buildAgentCliBaselines(harnesses);

/**
 * Build a neutral `AgentProbeTable` from registered dedicated `HarnessAdapter`s
 * (skipping `"any"` fallback adapters such as `genericAdapter`).
 */
export function buildAgentProbeTable(adapters: readonly HarnessAdapter[]): AgentProbeTable {
  const entries: AgentProcessProbe[] = [];
  for (const adapter of adapters) {
    if (!Array.isArray(adapter.nativeKinds) || adapter.nativeKinds.length === 0) continue;
    const kind = adapter.nativeKinds[0]!;
    entries.push({
      kind,
      appHints: [...adapter.nativeKinds, ...(adapter.appHints ?? [])],
      isProcess: (proc) => adapter.isOccupant(proc),
      ...(adapter.readPidSessionId ? { readPidSessionId: adapter.readPidSessionId.bind(adapter) } : {}),
      ...(adapter.readPidSessionRef ? { readPidSessionRef: adapter.readPidSessionRef.bind(adapter) } : {}),
      ...(adapter.pidSessionStrategy ? { pidStrategy: adapter.pidSessionStrategy } : {}),
    });
  }
  return createAgentProbeTable(entries);
}

/** Default probe table derived from the built-in harness registry and registered for backend drivers. */
export const defaultAgentProbes: AgentProbeTable = buildAgentProbeTable(harnesses);
registerDefaultAgentProbes(defaultAgentProbes);
