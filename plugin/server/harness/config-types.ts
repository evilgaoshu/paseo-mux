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

/** What an idle screen says about the permission mode. Anything not recognised exactly is `unknown`. */
export type ScreenMode =
  | { readonly kind: "mode"; readonly mode: string }
  | { readonly kind: "working" }
  /** `unlabelled`: an idle input box whose footer is there in full and names no mode, so an earlier label is gone. */
  | { readonly kind: "unknown"; readonly unlabelled?: true };

/** What a live process's arguments prove about its permission mode. Arguments that cannot be read are `unknown`, never `none`. */
export type ProcessMode =
  | { readonly kind: "mode"; readonly mode: string }
  | { readonly kind: "none" }
  | { readonly kind: "unknown" };

/**
 * Outcome of `HarnessAdapter.switchMode`:
 * - `switched`: the terminal shows the requested mode.
 * - `rejected`: no key was sent.
 * - `unavailable`: the session went through every mode it offers without meeting the requested one; it is now in `mode`.
 * - `uncertain`: a key may have been sent and the switch stopped there. `mode` is what the terminal shows (`null` = unreadable).
 */
export type ModeSwitchResult =
  | { type: "switched"; mode: string }
  | { type: "rejected"; code: string; message: string; overlayReason?: PromptRejectionReason }
  | { type: "unavailable"; mode: string; message: string }
  | { type: "uncertain"; mode: string | null; message: string; overlayReason?: PromptRejectionReason };

export interface ModeSwitchSupport {
  /** Optional: read-only parser of the permission mode shown on a visible idle screen (text without styling). */
  parseScreenMode?(plainScreen: string): ScreenMode;
  /** Optional, pure: a mode the live process itself proves. It outranks the screen and the launch choice. */
  processPermissionMode?(process: PaneProcessInfo): ProcessMode;
  /** `false` when the transcript never records a mode, so the screen may name it in a chat that has messages. */
  readonly transcriptRecordsMode?: false;
  /**
   * Optional: change the permission mode of a running idle session through its TUI. Local panes only, one guarded key at
   * a time; never enters or passes a mode that skips approvals; success is only what the terminal shows afterwards.
   */
  switchMode?(target: ConfigureTarget, mode: string, signal: AbortSignal, ctx: ConfigureContext): Promise<ModeSwitchResult>;
}
