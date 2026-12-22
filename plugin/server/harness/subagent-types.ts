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
  readonly linkedChildId?: string;
}

export interface DiscoveredSubagent {
  readonly canonicalId: string;
  readonly parentCanonicalId: string | null;
  readonly toolCallId: string;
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
