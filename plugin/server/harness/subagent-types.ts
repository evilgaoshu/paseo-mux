import type { HarnessHostContext, TranscriptLocator, TranscriptReader, TranscriptSnapshot } from "./types.js";

export type SubagentTerminalStatus = "completed" | "failed" | "canceled";
export type SubagentTurnState = "running" | SubagentTerminalStatus | null;

export interface ParentSubagentSpawn {
  readonly toolCallId: string;
  readonly timelineItemId: string;
  readonly title?: string;
  readonly description?: string;
  /** Adapter-declared: true only when parent turn cancellation stops this child too. */
  readonly cancelledWithParentTurn?: boolean;
  /** Explicit terminal outcome in the parent transcript, or null while running / async-launched. */
  readonly parentOutcome: SubagentTerminalStatus | null;
  /** When `parentOutcome` was recorded (ISO timestamp), so a resumed child can tell it from an earlier turn's. */
  readonly parentOutcomeAt?: string;
  /**
   * Per-child identifier when known.
   * When multiple spawns share one `toolCallId`, each MUST set a unique `linkedChildId`
   * matching the corresponding `DiscoveredSubagent`'s `canonicalId` (or `childAgentId`).
   */
  readonly linkedChildId?: string;
}

/** A terminal outcome a parent transcript recorded for one child agent id, spawn or no spawn. */
export interface ChildAgentOutcome {
  readonly outcome: SubagentTerminalStatus;
  /** ISO timestamp of the record. */
  readonly at?: string;
}

/** What a `TranscriptSnapshot` says about sub-agents, when the adapter supports them. */
export interface TranscriptSubagentFields {
  /** Sub-agent spawn invocations declared in the active branch. */
  readonly subagentSpawns?: readonly ParentSubagentSpawn[];
  /** Keyed by `DiscoveredSubagent.childAgentId`. */
  readonly childAgentOutcomes?: ReadonlyMap<string, ChildAgentOutcome>;
}

export interface DiscoveredSubagent {
  readonly canonicalId: string;
  readonly parentCanonicalId: string | null;
  /** Absent for a child that no spawn in the parent transcript announced. */
  readonly toolCallId?: string;
  readonly parentTimelineItemId?: string;
  readonly locator: TranscriptLocator;
  readonly title?: string;
  readonly description?: string;
  readonly cwd?: string;
  readonly cancelledWithParentTurn?: boolean;
  readonly statusHint?: SubagentTerminalStatus | null;
  /** When `statusHint` was last written (epoch milliseconds). */
  readonly statusHintAtMs?: number;
  readonly childAgentId?: string;
  /** Some of this child's own children have no spawn, so look for them even when its transcript declares none. */
  readonly hasUnannouncedChildren?: boolean;
}

export interface SubagentDiscoveryContext {
  readonly parentLocator: TranscriptLocator;
  readonly parentSnapshot: TranscriptSnapshot;
  readonly parentCanonicalId: string | null;
  readonly parentAgentId: string | null;
  readonly cwd: string;
  readonly host?: HarnessHostContext;
  readonly signal?: AbortSignal;
}

export interface SubagentWatchContext {
  readonly parentLocator: TranscriptLocator;
  readonly cwd: string;
  readonly host?: HarnessHostContext;
  readonly onChange: () => void;
}

export interface SubagentSupport {
  readonly supportsNesting?: boolean;
  /**
   * `discover` can find children that no spawn announced. It then runs even for a parent without spawns, and
   * `watchForNewSubagents` stays on while the chat is open.
   */
  readonly discoversUnannounced?: boolean;
  discover(ctx: SubagentDiscoveryContext): Promise<readonly DiscoveredSubagent[]>;
  openSubagentTranscript(locator: TranscriptLocator, options?: { pollMs?: number }): TranscriptReader;
  /**
   * Derive the state of the child's latest turn from explicit evidence; unreadable or unknown MUST return null.
   * Evidence recorded before that turn belongs to an earlier one and must be ignored.
   */
  childTurnState(params: {
    discovered: DiscoveredSubagent;
    childSnapshot: TranscriptSnapshot;
    parentSpawn?: ParentSubagentSpawn;
  }): SubagentTurnState;
  watchForNewSubagents?(ctx: SubagentWatchContext): (() => void) | null;
}

/**
 * Stable per-spawn identity key within one parent transcript.
 * Multiple spawns that share a `toolCallId` are distinguished by `linkedChildId`.
 */
export function subagentSpawnKey(spawn: Pick<ParentSubagentSpawn, "toolCallId" | "linkedChildId">): string {
  return spawn.linkedChildId ? `${spawn.toolCallId}\0${spawn.linkedChildId}` : spawn.toolCallId;
}

/** Group parent spawns by `toolCallId`, preserving chronological order within each group. */
export function groupParentSpawnsByToolCallId(
  spawns: readonly ParentSubagentSpawn[] | undefined,
): Map<string, ParentSubagentSpawn[]> {
  const byTool = new Map<string, ParentSubagentSpawn[]>();
  for (const spawn of spawns ?? []) {
    const group = byTool.get(spawn.toolCallId);
    if (group) group.push(spawn);
    else byTool.set(spawn.toolCallId, [spawn]);
  }
  return byTool;
}

/**
 * Resolve the exact `ParentSubagentSpawn` matching `discovered`.
 * Fails closed (`undefined`) when multiple spawns share `toolCallId` without an exact child-id match
 * or when a single spawn's `linkedChildId` conflicts with `discovered`.
 */
export function findParentSpawnForDiscovered(
  spawns: readonly ParentSubagentSpawn[] | undefined,
  discovered: Pick<DiscoveredSubagent, "toolCallId" | "canonicalId" | "childAgentId">,
): ParentSubagentSpawn | undefined {
  if (!spawns?.length) return undefined;
  let singleCandidate: ParentSubagentSpawn | undefined;
  let candidateCount = 0;
  for (const spawn of spawns) {
    if (spawn.toolCallId !== discovered.toolCallId) continue;
    if (
      spawn.linkedChildId !== undefined &&
      (spawn.linkedChildId === discovered.canonicalId ||
        (discovered.childAgentId !== undefined && spawn.linkedChildId === discovered.childAgentId))
    ) {
      return spawn;
    }
    candidateCount++;
    singleCandidate = spawn;
  }
  if (candidateCount !== 1 || !singleCandidate) return undefined;
  if (singleCandidate.linkedChildId === undefined) return singleCandidate;
  if (discovered.childAgentId === undefined && discovered.canonicalId === singleCandidate.toolCallId) {
    return singleCandidate;
  }
  return undefined;
}
