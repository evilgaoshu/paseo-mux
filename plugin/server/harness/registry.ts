import type { HarnessAdapter } from "./types.js";
import type { AgentCliVersionTarget } from "../cli-versions.js";
import { piAdapter } from "./pi/adapter.js";
import { claudeAdapter } from "./claude/adapter.js";
import { codexAdapter } from "./codex/adapter.js";
import { agyAdapter } from "./agy/adapter.js";
import {
  createAgentProbeTable,
  registerDefaultAgentProbes,
  type AgentProbeTable,
  type AgentProcessProbe,
} from "../backend/agent-probes.js";

/** One adapter per agent Mux can chat with; panes running anything else are ordinary terminals (resolve.ts). */
export const harnesses: readonly HarnessAdapter[] = [piAdapter, claudeAdapter, codexAdapter, agyAdapter];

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
 */
export function buildAgentProbeTable(adapters: readonly HarnessAdapter[]): AgentProbeTable {
  const probes: AgentProcessProbe[] = [];
  for (const adapter of adapters) {
    const kind = adapter.nativeKinds[0];
    if (kind === undefined) continue;
    probes.push({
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
  return createAgentProbeTable(probes);
}

/** Default probe table derived from the built-in harness registry and registered for backend drivers. */
export const defaultAgentProbes: AgentProbeTable = buildAgentProbeTable(harnesses);
registerDefaultAgentProbes(defaultAgentProbes);
