import type { BackendCapabilities, BackendRequestFn } from "../backend/pane-backend.js";
import type { TranscriptSnapshot } from "./types.js";

/** What an agent's own record says about the messages it has queued. Counts never go down within one file read. */
export interface QueuedInputCounters {
  /** Messages still queued. */
  readonly pending: number;
  /** Messages taken off the queue to run as a new step (including by "send now"). */
  readonly dequeued: number;
  /** Messages the running turn took in by itself. */
  readonly absorbed: number;
  /** Messages that left the queue without reaching the agent (e.g. recalled into the input box). */
  readonly withdrawn: number;
}

export interface QueuedInputSnapshot {
  /** Absent until the transcript records a queue. */
  readonly queuedInput?: QueuedInputCounters;
}

export interface QueueSendContext {
  readonly paneId: string;
  readonly terminalId: string;
  readonly target: { readonly pid: number; readonly instanceId: string };
  readonly request: BackendRequestFn;
  readonly capabilities?: BackendCapabilities;
  /** A fresh read of the transcript. */
  readonly readTranscript: () => Promise<TranscriptSnapshot | null>;
  /** Why the chat can no longer send now (a Stop, a card, the turn over, …), or `null`. Synchronous, so no wait can follow it. */
  readonly blocked: () => string | null;
  /** Called once the write attempt is over, so that Stop and messages need not wait for the confirmation. */
  readonly onWritten: () => void;
  readonly signal: AbortSignal;
}

/** `refused`: no key was sent. `uncertain`: a key may have been sent; nothing else is sent. */
export type QueueSendResult =
  | { readonly type: "sent" }
  | { readonly type: "refused"; readonly reason: string }
  | { readonly type: "uncertain"; readonly reason: string };

export interface QueueSendSupport {
  /**
   * Optional: make a working agent take its whole queue now. Local panes only; refuses with no key unless the screen
   * positively offers it, and reports `sent` only on evidence from the agent.
   */
  sendQueuedNow?(ctx: QueueSendContext): Promise<QueueSendResult>;
}
