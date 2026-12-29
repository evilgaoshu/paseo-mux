import { type DiscoveredSubagent, type ParentSubagentSpawn, subagentSpawnKey } from "./harness/subagent-types.js";

export function scopedKey(parentSessionId: string, key: string): string {
  return `${parentSessionId}\0${key}`;
}

/**
 * Sub-agents that must not be opened (again): closed by the user, or given up for newer ones at the count cap.
 * A child is remembered by its agent id too, which still names it once a spawn link changes its `canonicalId`.
 */
export class DismissedChildren {
  private readonly ids = new Set<string>();
  /** Per-parent spawn keys, for children whose `canonicalId` may differ from `linkedChildId`. */
  private readonly spawns = new Set<string>();

  add(parentSessionId: string, child: DiscoveredSubagent): void {
    this.ids.add(child.canonicalId);
    if (child.childAgentId) this.ids.add(child.childAgentId);
    const { toolCallId } = child;
    if (toolCallId === undefined) return;
    for (const linkedChildId of [child.canonicalId, child.childAgentId]) {
      if (linkedChildId) this.spawns.add(scopedKey(parentSessionId, subagentSpawnKey({ toolCallId, linkedChildId })));
    }
  }

  has(child: DiscoveredSubagent): boolean {
    return this.ids.has(child.canonicalId) || (child.childAgentId !== undefined && this.ids.has(child.childAgentId));
  }

  hasSpawn(parentSessionId: string, spawn: ParentSubagentSpawn, siblingCount: number): boolean {
    if (spawn.linkedChildId !== undefined) {
      if (this.ids.has(spawn.linkedChildId)) return true;
      if (this.spawns.has(scopedKey(parentSessionId, subagentSpawnKey(spawn)))) return true;
    }
    return siblingCount === 1 && this.ids.has(spawn.toolCallId);
  }

  clear(): void {
    this.ids.clear();
    this.spawns.clear();
  }
}
