import type { BackendCapabilities, BackendRequestFn } from "../backend/pane-backend.js";
import type { AgentSessionRef, PaneProcessInfo } from "../backend/protocol.js";
import type {
  HarnessConfig, HarnessHostContext, HarnessModel, PromptRejectionReason, TranscriptSnapshot,
} from "./types.js";

/** Transport used by an adapter's runtime `configure()` implementation. */
export type ConfigureTransport = "companion" | "tui-slash";

export interface ConfigureCapabilities {
  readonly model?: boolean;
  readonly thinking?: boolean;
  readonly transport?: ConfigureTransport;
  /** `false` when the CLI keeps its model across the in-process reset, so no `tui-slash` command is typed after one. */
  readonly syncAfterReset?: false;
}

/** Target identity passed to `HarnessAdapter.configure` (`ref` may be `null` at Turn 0 on lazy-ref harnesses). */
export interface ConfigureTarget {
  pid: number;
  ref: AgentSessionRef | null;
  instanceId: string;
}

export type ConfigureResult =
  | { type: "configured"; config: HarnessConfig }
  | { type: "rejected"; code: string; message: string; overlayReason?: PromptRejectionReason }
  /**
   * Bytes were written, so this is never `rejected`. `refused: true` means the agent itself reported, after the write,
   * that it did not apply the change (or is still asking whether to), or that nothing was selected in its picker; the
   * caller then must not say the change "may have been applied".
   */
  | { type: "uncertain"; message: string; overlayReason?: PromptRejectionReason; refused?: true };

export interface ConfigureContext {
  readonly paneId: string;
  readonly terminalId: string;
  readonly agentKind: string | null;
  readonly pane?: { paneId: string; terminalId: string; process: PaneProcessInfo };
  readonly request: BackendRequestFn;
  readonly capabilities?: (paneId?: string) => BackendCapabilities;
  readonly models: readonly HarnessModel[];
  readonly catalogModelIds: readonly string[];
  readonly currentSelection: { readonly model: string | null; readonly thinkingLevel: string | null };
  readonly snapshot: TranscriptSnapshot | null;
  readonly readTranscript: () => Promise<TranscriptSnapshot | null>;
  readonly host?: HarnessHostContext;
  readonly cwd: string;
  readonly promptSettleMs?: number;
  readonly configureTimeoutMs?: number;
  readonly configurePollMs?: number;
  readonly now: () => number;
}
