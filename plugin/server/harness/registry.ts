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

/** Dedicated adapters win for their backend agent kinds; the generic adapter is the single `"any"` fallback (resolve.ts). */
export const harnesses: readonly HarnessAdapter[] = [piAdapter, claudeAdapter, codexAdapter, agyAdapter, genericAdapter];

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

/**
 * Build a neutral `AgentProbeTable` from registered `HarnessAdapter`s.
 * Dedicated adapters (`nativeKinds: string[]`) take precedence; fallback adapters (`nativeKinds: "any"`)
 * may contribute explicit allowlisted probes via `processProbes`.
 */
export function buildAgentProbeTable(adapters: readonly HarnessAdapter[]): AgentProbeTable {
  const dedicated: AgentProcessProbe[] = [];
  const claimedKinds = new Set<string>();
  for (const adapter of adapters) {
    if (!Array.isArray(adapter.nativeKinds) || adapter.nativeKinds.length === 0) continue;
    const kind = adapter.nativeKinds[0]!;
    for (const nativeKind of adapter.nativeKinds) claimedKinds.add(nativeKind);
    dedicated.push({
      kind,
      appHints: [...adapter.nativeKinds, ...(adapter.appHints ?? [])],
      isProcess: (proc) => adapter.isOccupant(proc),
      ...(adapter.readPidSessionId ? { readPidSessionId: adapter.readPidSessionId.bind(adapter) } : {}),
      ...(adapter.readPidSessionRef ? { readPidSessionRef: adapter.readPidSessionRef.bind(adapter) } : {}),
      ...(adapter.pidSessionStrategy ? { pidStrategy: adapter.pidSessionStrategy } : {}),
      ...(adapter.detectTerminalPanelMarker
        ? { detectTerminalPanelMarker: adapter.detectTerminalPanelMarker.bind(adapter) }
        : {}),
      ...(adapter.classifyBlockedScreen ? { classifyBlockedScreen: adapter.classifyBlockedScreen.bind(adapter) } : {}),
    });
  }
  const extra: AgentProcessProbe[] = [];
  for (const adapter of adapters) {
    if (!adapter.processProbes?.length) continue;
    for (const probe of adapter.processProbes) {
      if (claimedKinds.has(probe.kind)) continue;
      claimedKinds.add(probe.kind);
      extra.push(probe);
    }
  }
  return createAgentProbeTable([...dedicated, ...extra]);
}

/** Default probe table derived from the built-in harness registry and registered for backend drivers. */
export const defaultAgentProbes: AgentProbeTable = buildAgentProbeTable(harnesses);
registerDefaultAgentProbes(defaultAgentProbes);
