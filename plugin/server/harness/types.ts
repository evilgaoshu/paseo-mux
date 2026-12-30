import type { ProviderMode, ProviderSessionConfig, ProviderTimelineItem, ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import type { AgentPidSessionContext, AgentProcessProbe } from "../backend/agent-probes.js";
import type { AgentSessionRef, AgentStatus, GuardedWriteMode, PaneProcessIdentityResult, PaneProcessInfo } from "../backend/protocol.js";
import type {
  ApprovalOptionDescriptor,
  ApprovalOptionScope,
  ApprovalTransport,
  DecisionConfirmation,
} from "../../shared/decision.js";
import type { InputMode } from "../../shared/rpc.js";
import type { HarnessSettingKey } from "../../shared/settings.js";
import type { PastSessionCapable } from "./past-session-types.js";
import type { SubagentSupport, TranscriptSubagentFields } from "./subagent-types.js";

export type {
  DiscoveredSubagent, ParentSubagentSpawn,
  SubagentDiscoveryContext,
  SubagentSupport,
  SubagentTerminalStatus,
  SubagentTurnState,
  SubagentWatchContext,
} from "./subagent-types.js";

export type {
  ApprovalOptionDescriptor,
  ApprovalOptionScope,
  ApprovalTransport,
  DecisionConfirmation,
  InputMode,
};
export { InputValidationFreezeError } from "../backend/types.js";

export type NativeTurnEnd = "completed" | "aborted" | "error" | "unknown";

/** How a session learns that a native turn ended: by reading the transcript, or from the backend's agent status alone. */
export type TurnEvidence = "transcript" | "status";

/** How a harness receives attached image file paths: native TUI bracketed paste (all-in-one or one-by-one) or inline text. */
export type ImagePasteMode = "bracketed-line" | "bracketed-each" | "text";

/**
 * When the backend populates `agent_session`:
 * - `"immediate"` (default): `agent_session` is expected at open; a missing ref freezes the chat.
 * - `"lazy"`: `agent_session` may initially be `null` (e.g. a hook that fires on the first prompt turn). The session
 *   stays active using the backend status evidence until the first non-null `agent_session` arrives on the bound terminal,
 *   adopts and persists it once, attaches the transcript reader, and freezes on any later session change.
 */
export type SessionRefTiming = "immediate" | "lazy";

/** Context passed to an adapter's open-time unresolvable-session-ref predictor. */
export interface UnresolvableSessionRefContext {
  readonly isRemote: boolean;
  readonly host?: HarnessHostContext;
  readonly signal?: AbortSignal;
}

/**
 * Result of predicting at chat open time whether a lazy-ref session can ever resolve its native session reference:
 * - `true` or `{ unresolvable: true, notice? }`: deterministically unresolvable (emit warning immediately on open).
 * - `false` or `"unknown"`: resolvable or uncertain (stay quiet on open; fall back to post-turn warning if still null).
 */
export type UnresolvableSessionRefPrediction =
  | boolean
  | "unknown"
  | {
      readonly unresolvable: true;
      readonly notice?: { readonly title: string; readonly description: string };
    };

/** Daemon host paths/env passed to adapter discovery and overview helpers. */
export interface HarnessHostContext {
  home: string;
  env: Readonly<Record<string, string | undefined>>;
}

/** Install status of an adapter's optional in-process companion extension. */
export interface CompanionInstallStatus {
  state: "current" | "outdated" | "missing" | "foreign" | "unknown";
  path?: string;
}

/** Overview facts folded from an agent's transcript file. */
export interface TranscriptSummary {
  /** The session header's timestamp. */
  sessionStartedAt: string | null;
  lastAssistantAt: string | null;
  /** Newest user or tool-result message. */
  lastUserAt: string | null;
  /** `provider/id`: the newest of a model_change entry and an assistant message's provider and model. */
  model: string | null;
  /** Single-line sanitised excerpt of the latest assistant text reply, or null when none/unreadable. */
  lastAssistantExcerpt: string | null;
  /** ISO timestamp of the entry that produced `lastAssistantExcerpt`, or null when unavailable. */
  lastAssistantExcerptAt: string | null;
}

/** Result of reading a transcript file for overview facts. */
export interface TranscriptRead {
  summary: TranscriptSummary;
  /** The session file's modification time, ISO. */
  mtime: string;
}

/** Pure line folder used by `TranscriptSummaryCache` to summarize a harness's JSONL format. */
export type TranscriptLineFolder = (previous: TranscriptSummary, lines: Iterable<string>) => TranscriptSummary;

/** One backend request on a pinned connection/daemon (the session deps' `request`). */
export type { BackendCapabilities, BackendRequestFn } from "../backend/pane-backend.js";
import type { BackendCapabilities, BackendRequestFn } from "../backend/pane-backend.js";
import type { OpenSessions } from "../bound-sessions.js";
import type { HookDecisionBroker } from "../hook-decision-broker.js";
import type { HookDecisionConnection, HookWireRequest } from "../hook-decision-protocol.js";
import type { ProcessIdentityReadOptions } from "./process-identity.js";

/**
 * Per-session pinned view of one backend pane. Never another daemon's: `request` is the connection the session
 * opened, and `signal` covers the session lifetime (or a discovery-scoped snapshot).
 */
export interface PaneObservation {
  readonly terminalId: string;
  /** Current pane id; follows pane moves. */
  paneId(): string | null;
  /** The session's pinned backend request. */
  request: BackendRequestFn;
  /** Session lifetime (or a discovery-scoped one). */
  readonly signal: AbortSignal;
}

export interface TranscriptLocator {
  path: string;
  nativeSessionKey: string;
  /** Live pane view; adapters must not persist the locator. */
  pane?: PaneObservation;
}
export interface TranscriptUsage {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  totalCostUsd?: number;
  contextWindowUsedTokens?: number;
  contextWindowMaxTokens?: number;
  /** `contextWindowMaxTokens` is only inferred from the model name; a window from the live model list is preferred. */
  contextWindowMaxInferred?: boolean;
  /** `contextWindowUsedTokens` is estimated: the conversation was compacted and the model has not replied since. */
  contextWindowUsedEstimated?: boolean;
}

export interface QuotaWindow {
  /** Percentage of the quota window already used (0..100). */
  usedPercent: number;
  /** Epoch milliseconds when this quota window resets, when known. */
  resetsAt?: number;
  /** Optional short label (e.g. model group name). */
  label?: string;
}

export interface QuotaGroup {
  /** Short cleaned group label, e.g. `"Gemini"` or `"Claude & GPT"`. */
  label: string;
  fiveHour?: QuotaWindow;
  weekly?: QuotaWindow;
}

export interface QuotaSnapshot {
  fiveHour?: QuotaWindow;
  weekly?: QuotaWindow;
  /** Per-model-group quota windows when the harness reports multiple groups. */
  groups?: QuotaGroup[];
  updatedAt?: string;
}

export interface QuotaRefreshContext {
  host?: HarnessHostContext;
  nowMs?: number;
  signal?: AbortSignal;
}

export interface QuotaCacheCapability {
  /** Absolute path to this harness's local quota cache file. */
  path(host?: HarnessHostContext): string;
  /** Passively read the local quota cache file (symlink/FIFO-safe, expired windows dropped). */
  read(host?: HarnessHostContext, nowMs?: number): Promise<QuotaSnapshot | null>;
}

export type SlashCommandEffect = "turn" | "local" | "panel" | "session" | "unknown";
export type TerminalOverlayState = "closed" | "open" | "unknown";

export interface HarnessCommand {
  /** Command name without leading `/`, e.g. `"compact"` or `"plan"`. */
  name: string;
  description: string;
  argumentHint?: string;
  kind?: "command" | "skill";
  /** Behavioral effect class for this slash command. */
  effect?: SlashCommandEffect;
}

/**
 * Why a transcript that exists could not be read at all: `oversized` = past the reader's byte / line / entry caps,
 * `unsafe` = a symlink, symlinked ancestor or non-regular file the reader refuses to follow.
 */
export type TranscriptUnreadableReason = "oversized" | "unsafe";

export interface TranscriptSnapshot extends QueuedInputSnapshot, UserRowSnapshot, TranscriptSubagentFields {
  items: ProviderTimelineItem[];
  timestamps: Readonly<Record<string, string>>;
  title?: string;
  updatedAt?: string;
  chainHead: string | null;
  chainIds: readonly string[];
  /** Native state, never inferred from the last display row. */
  turnState: "idle" | "working" | "unknown";
  lastTurnEnd?: NativeTurnEnd;
  lastTurnEndId?: string;
  /** Native entry id of the latest non-user turn trigger (e.g. background task wakeup) in the active branch. */
  lastSystemTurnStartId?: string;
  /** P3.5: last user-selected model (`provider/id`) from the active chain; undefined when the chain records none. */
  model?: string;
  /** P3.5: last recorded thinking level (`null` = off/cleared); undefined when the chain records none (use the live config). */
  thinkingLevel?: string | null;
  /**
   * Last observed permission mode id from the transcript/rollout:
   * - `undefined`: no permission-mode record present yet.
   * - `string`: recognized permission mode id observed from evidence.
   * - `null`: transcript explicitly recorded an unrecognized/custom mode or policy combo (clears any seeded/stale mode).
   */
  readonly mode?: string | null;
  /** How many permission-mode records the transcript holds, so a newer record can be told from the same old one. */
  readonly modeRecords?: number;
  /** Token usage and active context-window fill derived from the transcript. */
  usage?: TranscriptUsage;
  /** Commands the conversation's own record says it has; absent until it records them. */
  commands?: readonly HarnessCommand[];
  /** Passive subscription quota windows (5h / weekly) when reported natively in the transcript. */
  quota?: QuotaSnapshot;
  /**
   * Set when the transcript file exists but cannot be read (the snapshot is then empty with `turnState: "unknown"`).
   * Consumers must report this reason instead of reading the empty snapshot as a branched or busy conversation.
   */
  unreadable?: TranscriptUnreadableReason;
  extendsPrevious(previous: TranscriptSnapshot): boolean;
}

/** P3.5 model and thinking selection (contract frozen 2026-10-12 from the P3.5 spike). */
export interface HarnessModel {
  /** Exact id Paseo shows and sends back, e.g. `provider/id`. */
  id: string;
  label: string;
  provider?: string;
  /** Optional description shown in Paseo's model picker (defaults to `provider` when omitted). */
  description?: string;
  /** Allowed thinking levels; empty for a model without reasoning. */
  thinkingLevels: readonly string[];
  /**
   * Whether Paseo should prepend an implicit `"off"` option ahead of `thinkingLevels` (defaults to `true`).
   * Set to `false` when `thinkingLevels` is already the exact allowed set.
   */
  allowThinkingOff?: boolean;
  /** Optional display labels for thinking levels (e.g. `{ xhigh: "Extra" }`). */
  thinkingLevelLabels?: Readonly<Record<string, string>>;
  defaultThinkingLevel?: string;
  contextWindow?: number;
}
export interface HarnessConfig {
  model: string | null;
  /** Resolved current level (`null` when the model has no reasoning or it is off). */
  thinkingLevel: string | null;
  models: readonly HarnessModel[];
}
export type {
  ConfigureCapabilities,
  ConfigureContext,
  ConfigureResult,
  ConfigureTarget,
  ConfigureTransport,
  ModeSwitchResult,
  ModeSwitchSupport,
} from "./config-types.js";
import type { ConfigureCapabilities, ConfigureContext, ConfigureResult, ConfigureTarget, ModeSwitchSupport } from "./config-types.js";
import type { QueuedInputSnapshot, QueueSendSupport } from "./queue-types.js";
import type { UserRowSnapshot } from "./user-row-types.js";
export interface ConfigTarget { pid: number; ref: AgentSessionRef; instanceId: string; }

export type ApprovalAllowScope = "once" | "trust" | "none";

export type ApprovalOptionTargetScope = "once" | "session" | "persistent";
export interface ApprovalOptionTarget {
  readonly index: number;
  readonly label: string;
  readonly scope: ApprovalOptionTargetScope;
  readonly workspaceTrust?: boolean;
}

/** P3.6 approvals and questions (contract frozen 2026-10-14). Ids are opaque, harness-issued and never reused. */
export interface PendingApproval {
  id: string;
  kind: "tool";
  toolName: string;
  /** The harness's own dialog title, e.g. `Allow tool: bash`. */
  title: string;
  reason?: string;
  /** Tool arguments; `{ truncated: true }` when too large to ship. */
  args?: unknown;
  /** Structured Paseo tool call detail, when extracted by the harness. */
  detail?: ProviderToolCallDetail;
  /**
   * Optional screen-only summary override for overview rows (`summarizePendingDecision`).
   * Set whenever `detail`/`reason` includes auxiliary local detail (such as a hook payload)
   * so auxiliary command text never surfaces on the overview page.
   */
  overviewSummarySource?: {
    readonly detail?: ProviderToolCallDetail | null;
    readonly reason?: string | null;
  };
  approvalMode?: string;
  /** Structured TUI options observed for this approval, when available. */
  options?: readonly ApprovalOptionDescriptor[];
  /** Cursor-stripped deterministic hash of `options`, when structured options were parsed. */
  optionsKey?: string;
  /** True when the observed TUI options passed structural navigability checks (contiguous indices, no ambiguous wrap or bottom cut-off). */
  optionsNavigable?: boolean;
  /** What the Allow button on this card may confirm (`"none"` = Deny-only; absent = non-TUI approval). */
  allowScope?: ApprovalAllowScope;
  /** True when the dialog or command shown on this card is cut off on screen or truncated to fit the card (Allow must be refused). */
  truncated?: boolean;
  /** Why this approval card's content is incomplete (`"screen_cutoff"` or `"card_truncated"`). */
  truncationReason?: "screen_cutoff" | "card_truncated";
  /** Earlier placeholder/unrecognised approval card id replaced by this fuller card. */
  supersedes?: string;
  /** Agent-neutral delivery channel for this approval card. */
  transport?: ApprovalTransport;
  /** True when this pending approval originates from a subagent rather than the main thread. */
  subagent?: boolean;
  /** Bounded wait duration in ms before automatic fallback to the terminal dialog, when known. */
  waitMs?: number;
  createdAt: string;
}
export interface QuestionCardCapabilities {
  /** Whether free-text "Other" input is supported for this question card. */
  readonly allowOther?: boolean;
  /** Whether empty selection is allowed (when omitted, defaults to per-question `item.multi`). */
  readonly allowEmpty?: boolean;
  /** Whether answers submitted from Paseo can be delivered (when `false`, card is read-only). */
  readonly answerable?: boolean;
  /** Label for the dismiss/chat-instead button, or `null` to omit dismiss. */
  readonly dismissLabel?: string | null;
  /** Action taken when `behavior: "deny"` arrives (`"chat"` legacy default, `"deny"`, or `"none"` to refuse). */
  readonly dismissBehavior?: "chat" | "deny" | "none";
}
export interface PendingQuestionItem {
  id: string;
  question: string;
  header?: string;
  options: { label: string; description?: string }[];
  multi: boolean;
  recommended?: number;
}
export interface PendingQuestion {
  id: string;
  kind: "question";
  toolName: string;
  questions: PendingQuestionItem[];
  capabilities?: QuestionCardCapabilities;
  transport?: ApprovalTransport;
  description?: string;
  truncated?: boolean;
  truncationReason?: "screen_cutoff" | "card_truncated";
  supersedes?: string;
  /** Static overview summary (when set, overview never copies raw question/option text). */
  overviewSummary?: string;
  /** When true, persisted/timeline decision rows use a static title and omit question/option answers. */
  redactDecisionRow?: boolean;
  createdAt: string;
}
export type PendingDecision = PendingApproval | PendingQuestion;
export type DecisionOutcome = "approved" | "denied" | "answered" | "cancelled" | "timed_out" | "chat" | "withdrawn";
export type DecisionSource = "paseo" | "terminal" | "system";
export interface QuestionAnswer { id: string; selectedOptions: string[]; customInput?: string; }
export interface DecisionRecord {
  /** Monotonic per harness instance; snapshots return records with `seq > cursor`. */
  seq: number;
  id: string;
  kind: "tool" | "question";
  outcome: DecisionOutcome;
  source: DecisionSource;
  answer?: QuestionAnswer[];
  optionLabel?: string;
  optionScope?: ApprovalOptionScope;
  transport?: ApprovalTransport;
  confirmation?: DecisionConfirmation;
  note?: string;
  at: string;
}
export interface ApprovalSnapshot {
  pending: PendingDecision[];
  outcomes: DecisionRecord[];
  cursor: number;
  /** The requested cursor predates the oldest retained outcome: some outcomes were dropped. */
  lost: boolean;
}
export type Decision =
  | { type: "allow"; readonly actionId?: string; readonly option?: ApprovalOptionTarget }
  | { type: "deny"; feedback?: string }
  | { type: "answer"; answers: QuestionAnswer[] }
  | { type: "chat" };
export type ResolveResult =
  | { type: "resolved"; outcome: DecisionRecord; mode?: GuardedWriteMode }
  | { type: "rejected"; code: string; message: string; outcome?: DecisionRecord; mode?: GuardedWriteMode; superseded?: boolean; stillPending?: boolean }
  | { type: "uncertain"; message: string };
/** Result of attempting to interrupt pending hook-backed approval request(s) on user Stop. */
export type HookInterruptResult =
  | { readonly type: "none" }
  | { readonly type: "interrupted"; readonly outcomes: readonly DecisionRecord[] }
  | { readonly type: "pending"; readonly message: string }
  | { readonly type: "rejected"; readonly message?: string }
  | { readonly type: "uncertain"; readonly message: string };
/** Agent-neutral dependencies injected when creating a per-plugin-instance hook approval runtime. */
export interface HookApprovalRuntimeDeps {
  readonly broker: HookDecisionBroker<unknown>;
  readonly openSessions: OpenSessions;
  /** Read-only active-viewer lease check (must never create or extend a lease). */
  readonly hasActiveViewer: (terminalId: string, paseoAgentId?: string | null) => boolean;
  /** Optional subscription notified when a viewer lease is released, forgotten, or pruned. */
  readonly onViewerLeaseChange?: (listener: () => void) => () => void;
  /** Configured main-thread hook wait duration in seconds (`0` disables waiting; default `30`). */
  readonly getWaitSeconds: () => number | Promise<number>;
  readonly host?: HarnessHostContext;
  readonly now?: () => number;
}
/** Per-plugin-instance hook approval runtime owned by one harness adapter. */
export interface HookApprovalRuntime {
  /** Validate and admit (or immediately fallback) one incoming wire request routed to this adapter. */
  handleRequest(request: HookWireRequest, connection: HookDecisionConnection): Promise<void>;
  /** Approval adapter hooks bound to this runtime's broker and TUI fallback. */
  readonly approvalSupport: Pick<
    HarnessAdapter,
    "snapshotApprovals" | "resolveApproval" | "interruptPendingHookApprovals" | "cancelPendingHookApprovals"
  >;
  /** Release runtime-owned subscriptions/timers on plugin reload or shutdown. */
  stop?(): void;
}
/** Session observation context passed to approval adapters that interact via the terminal backend. */
export interface ApprovalContext {
  pane: PaneObservation;
  status: AgentStatus;
  /** Bound workspace working directory for local session transcript resolution, when known. */
  cwd?: string;
  /** Optional daemon host paths/env for local auxiliary readers (defaults to process host when omitted). */
  host?: HarnessHostContext;
  /** Optional backend capabilities for the bound pane (used to gate remote process identity queries). */
  capabilities?: BackendCapabilities;
  /** Optional injectable local OS process identity reader (defaults to `processInstanceId`). */
  readProcessInstanceId?: (pid: number, opts?: ProcessIdentityReadOptions) => Promise<string>;
}
/** P3.5B: a sibling native session forked off ours by another process. */
export interface NativeFork { path: string; sessionId: string; }
export interface TranscriptReader {
  /** `signal` aborts an in-flight re-read; readers may ignore it. */
  snapshot(signal?: AbortSignal): Promise<TranscriptSnapshot>;
  /** Notify when the underlying transcript may have changed (P2A live sync). */
  subscribe(listener: () => void): () => void;
  close(): void;
}
/** Result of an adapter's own Stop. "idle" = nothing was running; "requested" = asked, but not yet seen to settle. */
export type InterruptResult =
  | { type: "stopped" | "requested" | "idle" }
  | { type: "fallback"; keys: readonly string[] }
  | { type: "rejected" | "uncertain"; message: string };
/** Read-only context passed when Stop left the agent working and the adapter may explain why. */
export interface InterruptStillWorkingContext {
  readonly paneId: string;
  /** Key label that was sent (e.g. `"esc"` or `"interrupt"`). */
  readonly keyLabel: string;
  /** Latest transcript snapshot, when available. */
  readonly snapshot: TranscriptSnapshot | null;
  /** Read-only backend RPC function (e.g. `pane.read`) for best-effort live screen inspection. */
  readonly request: BackendRequestFn;
  readonly signal: AbortSignal;
}
/**
 * Delivery-safety classification for `ProviderError.code` on failed `session.prompt_result` events
 * (always paired with a self-explanatory `message`):
 * - `"not_written"` — nothing was written to the terminal/agent; safe to resend (pre-write
 *   validation/state guards, `Unknown session`, pre-send input check rejection/freeze, definite
 *   pre-write backend rejection).
 * - `"written_not_submitted"` — text or image paths were written into the terminal input box,
 *   but Enter was not sent; do not resend, submit or clear in the terminal (post-paste pre-Enter
 *   guards, mixed image+text rejection after paste, `PromptDelivery` `"written_not_submitted"`).
 * - `"delivery_uncertain"` — bytes may have been written or submitted and delivery could not
 *   be confirmed; do not resend, check the terminal (steer `"uncertain"` or post-delivery throw,
 *   `bindingLost` while pending after delivery started, uncertain auto turn failure).
 */
export type PromptErrorCode = "not_written" | "written_not_submitted" | "delivery_uncertain";

/**
 * Machine-readable reason why a pre-send input check or delivery refused/halted because of a terminal overlay
 * (used by the core session controller to update `terminalOverlay` without parsing user-facing message text):
 * - `"terminal_panel_open"` — a panel/modal marker (or interactive dialog) was detected on screen (`terminalOverlay = "open"`).
 * - `"terminal_screen_unrecognised"` — the screen could not be read or no input box was recognised on a
 *   `requireRecognisedInputBox` backend (`terminalOverlay = "unknown"`).
 */
export type PromptRejectionReason = "terminal_panel_open" | "terminal_screen_unrecognised";

/** Structured rejection returned by `checkPromptInput`, `checkResetInput`, or `submitPrompt`. */
export type PromptRejection = {
  type: "rejected";
  message: string;
  /** Optional machine-readable reason when the refusal reflects live terminal overlay state. */
  reason?: PromptRejectionReason;
  /** The refusal is about text that may only be a grey suggestion; keep any location appended to it short. */
  unverifiedDraft?: true;
};

/**
 * Outcome returned by `HarnessAdapter.submitPrompt`:
 * - `"accepted"` — prompt was written and submitted to the agent.
 * - `"rejected"` — nothing was written to the terminal; reserved turn is released and retries are safe.
 * - `"written_not_submitted"` — text or attachments were written into the terminal input box, Enter
 *   was refused, reserved turn is released, and the prompt must never be resent.
 * - `"uncertain"` — bytes may have been written or submitted and delivery could not be confirmed;
 *   never resend.
 */
export type PromptDelivery =
  | { type: "accepted" }
  | PromptRejection
  | { type: "written_not_submitted"; message: string; reason?: PromptRejectionReason }
  | { type: "uncertain"; message: string };
/**
 * Outcome of `HarnessAdapter.confirmInProcessReset`:
 * - `absent`: no reset picker on screen (not drawn yet, or the agent needs none); nothing was sent.
 * - `confirmed`: the keep-working-directory choice was written and accepted by the backend guard.
 * - `refused`: a picker is (or may be) open but was not recognised exactly, or the guard refused; nothing was sent.
 * - `uncertain`: the write failed after it may have begun; never resend.
 */
export type InProcessResetConfirmation =
  | { type: "absent" }
  | { type: "confirmed" }
  | { type: "refused"; reason: string }
  | { type: "uncertain"; message: string };
/** "unknown" = the harness could not tell (transport failure, identity mismatch, unrecognized reply). */
export type RestoredPromptOutcome = "cleared" | "kept" | "unknown" | "unsupported";
export interface InputTarget {
  pid: number;
  /** Null only while a lazy session ref has not been reported yet. */
  ref: AgentSessionRef | null;
  /** The backend's `agent` kind for the bound pane as last validated (null = none detected). */
  agentKind?: string | null;
  /** The bound pane; process info as last validated. */
  pane?: { paneId: string; terminalId: string; process: PaneProcessInfo };
  /** Backend-supplied process identity from `pane.process_identity` when available (avoids local `/proc` reads). */
  processIdentity?: PaneProcessIdentityResult;
  /** Resolved backend capabilities for the bound pane, when supplied by the backend client. */
  capabilities?: BackendCapabilities;
}
export interface PromptDeliveryContext {
  /** Correlates an accepted prompt echo with the Paseo optimistic user row. */
  clientMessageId?: string;
  /** `"auto"` (default) starts a new turn while idle; `"steer"` sends mid-turn guidance while working. */
  delivery?: "auto" | "steer";
  /** True when image attachments were just pasted into the input box before submitting follow-up text. */
  hasPastedAttachments?: boolean;
  /** Exact saved attachment paths already pasted before follow-up text (strictly allowlisted in leading prefix checks). */
  expectedAttachmentPaths?: readonly string[];
  /** Tests: override settle delay between pasting prompt text and verifying the terminal screen before Enter. */
  promptSettleMs?: number;
  /** The text can open a completion menu (see `rewritePrompt`): check the screen before Enter as for a `/command`. */
  mayOpenCompletion?: boolean;
  /** The chat's folder, and what Paseo's `/` menu lists for it. */
  cwd?: string;
  listedCommands?: readonly HarnessCommand[];
  /** Whether submitting Enter should mark a prompt turn submitted on the backend (default `true`; `false` for non-turn local commands). */
  markPromptSubmitted?: boolean;
  /** When `true`, refuse with zero bytes written unless the input box is recognised and guarded split-verify runs. */
  requireRecognisedInputBox?: boolean;
  /** Backend capabilities for the target pane (`PaneBackendClient.capabilities`). Absent on minimal test harnesses. */
  capabilities?: (paneId?: string) => BackendCapabilities;
  signal: AbortSignal;
  request: BackendRequestFn;
}

/** Permission modes declared by a harness adapter for Paseo's provider catalog and launch UI. */
export interface PermissionModesSpec {
  readonly modes: readonly ProviderMode[];
  readonly defaultMode?: string;
}

/** How to start a new agent of this harness; absent = the harness is import/bind only. */
export interface LaunchSpec {
  /** The backend `agent.start` kind; distinct from the adapter id, which owns persistence. */
  readonly kind: string;
  args(config: ProviderSessionConfig): string[];
}

/** Fixed allowlisted CLI version probe declared by a harness adapter for `mux.diagnostics`. */
export interface CliVersionProbeSpec {
  /** Executable name or absolute path. */
  readonly command: string;
  /** Primary version arguments (e.g. `["--version"]`). */
  readonly args: readonly string[];
  /** Optional fallback argument vectors tried only when `args` yields no version. */
  readonly fallbackArgs?: readonly (readonly string[])[];
  /** Verified minimum CLI version baseline used for non-blocking compatibility warnings. */
  readonly verifiedBaseline?: string;
}

export interface HarnessAdapter extends ModeSwitchSupport, Pick<AgentProcessProbe, "classifyBlockedScreen">, PastSessionCapable, QueueSendSupport {
  /** Persistence owner and `mux-<id>` provider id suffix. */
  readonly id: string;
  readonly label: string;
  /** Plugin setting key that enables/disables new work for this adapter; absent = always enabled. */
  readonly settingKey?: HarnessSettingKey;
  /** Plugin-directory-relative path to a self-contained SVG; Paseo shows it beside this harness's chats and import rows. */
  readonly icon?: string;
  /** http(s) documentation URL surfaced on Paseo's provider metadata. */
  readonly docsUrl?: string;
  /** Optional installation links surfaced on Paseo's provider metadata (never performs network update checks or installs). */
  readonly installation?: {
    readonly installUrl?: string;
    readonly updateUrl?: string;
  };
  /** The backend `agent` values this adapter claims. */
  readonly nativeKinds: readonly string[];
  /** Optional: extra OSC/status app names (e.g. `"claude-code"`, `"antigravity-cli"`) normalized to this adapter's native kind. */
  readonly appHints?: readonly string[];
  /** Optional: local Layer-3 PID-to-session-ID reader injected into backend drivers via `AgentProbeTable`. */
  readPidSessionId?(pid: number, ctx?: AgentPidSessionContext): Promise<string | null>;
  /** Optional: local Layer-3 PID-to-session-ref reader when a harness supplies a typed ref (`path` or `id`). */
  readPidSessionRef?(pid: number, ctx?: AgentPidSessionContext): Promise<AgentSessionRef | null>;
  /** Optional: which foreground PID from `PaneProcessInfo` to pass to `readPidSessionId` / `readPidSessionRef` (`"pgrp-first"` default, or `"fg-first"`). */
  readonly pidSessionStrategy?: "pgrp-first" | "fg-first";
  /** The backend integration this adapter requires; null = no integration required. */
  readonly muxIntegration: string | null;
  /** Launch description; absent = import/bind only. */
  readonly launch?: LaunchSpec;
  /** Optional: permission modes exposed in the provider catalog and selectable on launch. */
  readonly permissionModes?: PermissionModesSpec;
  /** Optional: native TUI slash command (`/clear` or `/new`) that resets the conversation in-process; falls back to restart. */
  readonly inProcessResetCommand?: "/clear" | "/new";
  /** Optional: session commands whose new ref may appear only on the next turn. `createdAtMs` (`null` = unknown) identifies the session they created. */
  readonly lazySessionReset?: { readonly commands: readonly string[]; createdAtMs(ref: AgentSessionRef): number | null };
  /**
   * Optional pre-reset terminal draft/dialog check run before in-place reset or in-pane `SIGTERM`
   * relaunch so unsent terminal text is never destroyed. Defaults to `checkPromptInput` when absent.
   */
  checkResetInput?(
    target: InputTarget & { instanceId: string; paneId: string; terminalId: string },
    ctx: PromptDeliveryContext,
  ): Promise<PromptRejection | null>;
  /**
   * Optional custom delivery for `inProcessResetCommand` when the adapter's normal `submitPrompt`
   * bypasses TUI slash-command dispatch (e.g. Pi's companion `sendUserMessage`). Defaults to `submitPrompt`.
   */
  submitInProcessReset?(
    target: InputTarget & { instanceId: string; paneId: string; terminalId: string },
    ctx: PromptDeliveryContext,
  ): Promise<PromptDelivery>;
  /**
   * Optional: answer a picker the agent opens for its own `inProcessResetCommand` (e.g. Codex `/new` asking where
   * the new conversation should run) with the option that keeps the current working directory. Called while the
   * reset waits for the session to switch. Sends keys only through `pane.guarded_send_keys`, pinned to the screen
   * it parsed and to `target.pid`, and only when that picker is recognised exactly with the cursor on that option;
   * anything else sends nothing.
   */
  confirmInProcessReset?(
    target: { pid: number; paneId: string },
    ctx: PromptDeliveryContext,
  ): Promise<InProcessResetConfirmation>;
  /** Optional: allowlisted CLI version probe surfaced in `mux.diagnostics`. */
  readonly cliVersion?: CliVersionProbeSpec;
  /** When `agent_session` arrives; defaults to `"immediate"`. */
  readonly sessionRefTiming?: SessionRefTiming;
  /**
   * Optional warning notice emitted once when a `sessionRefTiming: "lazy"` session finishes a turn while its
   * native session reference is still unresolved (so transcript replies cannot be displayed in chat).
   * Dismissed automatically if a native session reference is later adopted.
   */
  readonly unresolvedSessionNotice?: { readonly title: string; readonly description: string };
  /**
   * Optional open-time predictor for `sessionRefTiming: "lazy"` adapters: returns `true` (or
   * `{ unresolvable: true, notice? }`) only when the running process's `argv` and backend capabilities
   * deterministically guarantee that no native session reference will arrive on turn 1.
   * Returning `false` or `"unknown"` defers to the post-turn fallback notice.
   */
  predictUnresolvableSessionRef?(
    argv: readonly string[],
    capabilities: BackendCapabilities | undefined,
    ctx: UnresolvableSessionRefContext,
  ): Promise<UnresolvableSessionRefPrediction> | UnresolvableSessionRefPrediction;
  /** How a session learns that a native turn ended. */
  readonly turnEvidence: TurnEvidence;
  /**
   * Set only when a fresh read of the same transcript yields the same `chainHead`, and no later message can get that
   * head again. A head settled after an early Stop may then outlive a plugin reload.
   */
  readonly durableChainHead?: boolean;
  /** Directories this adapter's session files may live under (used to confine overview transcript reads). */
  sessionRoots?(ctx: HarnessHostContext): string[];
  /** Resolve an `AgentSessionRef` (including `kind: "id"`) to an on-disk transcript path for overview facts. */
  resolveSessionFile?(ref: AgentSessionRef, ctx: HarnessHostContext & { cwd: string; signal?: AbortSignal }): Promise<string | null> | string | null;
  /** Pure JSONL line folder for overview activity/model summarization inside `TranscriptSummaryCache`. */
  foldTranscriptLines?: TranscriptLineFolder;
  /** Optional custom transcript summarizer for overview facts (bypasses `TranscriptSummaryCache` when provided). */
  summarizeTranscript?(ref: AgentSessionRef, ctx: HarnessHostContext & { cwd: string; deadlineMs: number; signal?: AbortSignal }): Promise<TranscriptRead | null>;
  resolveTranscript(ref: AgentSessionRef | null, ctx: { cwd: string; pane?: PaneObservation; remote?: boolean }): Promise<TranscriptLocator | null>;
  nativeSessionKey(ref: AgentSessionRef): string;
  openTranscript(locator: TranscriptLocator): TranscriptReader;
  /** Process-local input endpoint; identity survives pane moves, not process replacement. */
  inspectInput(target: InputTarget, signal?: AbortSignal): Promise<{
    pid: number;
    instanceId: string;
    /** Present when input is running in a degraded fallback mode (e.g. without an active companion). */
    degraded?: { title?: string; description: string };
  }>;
  /**
   * Optional pre-send terminal input check run before pasting attachments (so images/files do not merge with a
   * leftover terminal draft). Returns a definite rejection when unsafe, or null when safe / unrecognisable.
   */
  checkPromptInput?(
    target: InputTarget & { instanceId: string; paneId: string; terminalId: string },
    text: string,
    ctx: PromptDeliveryContext,
  ): Promise<PromptRejection | null>;
  submitPrompt(target: InputTarget & { instanceId: string; paneId: string; terminalId: string }, text: string, ctx: PromptDeliveryContext): Promise<PromptDelivery>;
  /**
   * Optional: undo what this CLI itself adds when it records a delivered prompt (e.g. a wrapper around a long paste, chips
   * for the `pastedImages` images pasted ahead of it). Pure, and used only to match a transcript row to a submitted prompt,
   * never for display: return the recorded text as it is (outer whitespace aside) when in doubt, since a false
   * match hides someone else's message.
   */
  unwrapRecordedPrompt?(recorded: string, submitted: { pastedImages: number }): string;
  readonly interruptKeys: readonly string[];
  /**
   * Optional: stop the running turn through the harness's own identity-checked channel. Replaces the interrupt keys
   * for this adapter's agents (a shell binding keeps its keys). One attempt, never retried.
   */
  interrupt?(target: InputTarget & { instanceId: string }, signal?: AbortSignal): Promise<InterruptResult>;
  /**
   * Optional: explain why a sent interrupt key left the agent still working (for example background workers that the
   * interrupt key does not cancel). Called only on the `still_working` warning path; must stay read-only, never send
   * keys, and return `null`/`undefined` to keep the default warning description.
   */
  describeInterruptStillWorking?(
    ctx: InterruptStillWorkingContext,
  ): Promise<string | null | undefined> | string | null | undefined;
  readonly promptWhileWorking: "reject";
  /** True when the harness accepts mid-turn steering (`delivery: "steer"`) while actively working (never while blocked or in a shell). */
  readonly supportsSteer?: boolean;
  /** Optional terminal shortcut hint shown while mid-turn steers are queued (e.g. Option+Up in terminal). */
  readonly steerEditHint?: string;
  /** How saved image paths are delivered to this harness's TUI (`"text"` default). */
  readonly imagePasteMode?: ImagePasteMode;
  /** Optional: text to paste for one saved image path when this TUI needs another spelling of it (one paste per image only). */
  pastedImageText?(imagePath: string): string;
  isOccupant(proc: PaneProcessInfo): boolean;
  readonly blockedHint: string;
  /** Optional: input companion install check; a not-ok result keeps import read-only. */
  inputCompanionStatus?(): Promise<{ ok: boolean; diagnostic?: string }>;
  /**
   * Optional: called once after a `+ New` launch reports ready and before the first binding validates, with the
   * launched local occupant's PID. Waits (bounded, best effort) until the adapter's input channel for that process is
   * reachable, so the first binding does not record a startup-time fallback identity that the next validation would
   * freeze as `input_identity_changed`. Must resolve on timeout or abort; never sends input.
   */
  awaitLaunchedInput?(pid: number, signal: AbortSignal): Promise<void>;
  /** Optional: structured install status of this adapter's companion extension (overview/diagnostics). */
  companionStatus?(ctx?: HarnessHostContext): Promise<CompanionInstallStatus>;
  /** Writes the input companion. Only ever called for an explicit user action; `replace` overwrites a file that isn't ours. */
  installCompanion?(ctx: HarnessHostContext | undefined, options: { replace: boolean }): Promise<CompanionInstallStatus>;
  /**
   * Optional: safely triggers an in-place companion reload in a running local idle pane (e.g. after installing or
   * updating the companion) without restarting the process. Never throws on normal refusal; returns a structured verdict.
   */
  reloadCompanion?(
    target: { terminalId: string; paneId: string; pid: number; ref: AgentSessionRef | null },
    ctx: { request: BackendRequestFn; capabilities?: (paneId?: string) => BackendCapabilities; signal: AbortSignal },
  ): Promise<{ status: "reloaded" | "skipped" | "failed"; reason?: string }>;
  /** Optional: per-field runtime configure capabilities (`model`, `thinking`, `transport`). */
  readonly configureCapabilities?: ConfigureCapabilities;
  /** P3.5A: live model/thinking state and the install-wide model list. */
  readConfig?(target: ConfigTarget, signal?: AbortSignal): Promise<HarnessConfig>;
  /** P3.5A: change model and/or thinking level; only while idle; validates exactly, applies nothing on refusal. */
  configure?(
    target: ConfigureTarget,
    changes: { model?: string; thinkingLevel?: string },
    signal?: AbortSignal,
    ctx?: ConfigureContext,
  ): Promise<ConfigureResult>;
  /** Optional: read-only parser extracting active model/effort from a visible idle screen (returns `null` when unknown). */
  parseScreenConfig?(
    screenText: string,
    models?: readonly HarnessModel[] | null,
  ): { model?: string; thinkingLevel?: string | null } | null;
  /** Optional: discover available models and defaults without requiring an already-open session. */
  readCatalog?(ctx?: { cwd?: string; host?: HarnessHostContext; signal?: AbortSignal }): Promise<HarnessConfig | null>;
  /** Optional: compute a cache key for Paseo's catalog cache; return `undefined` to disable cross-scope caching. */
  getCatalogCacheKey?(options: {
    scope: "global" | "workspace";
    cwd?: string;
    host?: HarnessHostContext;
  }): Promise<string | undefined> | string | undefined;
  /** Optional Paseo catalog refresh policy (`"on_demand"` recommended when `readCatalog` spawns a CLI / network probe). */
  readonly catalogRefresh?: "background" | "on_demand";
  /**
   * Optional: normalize a harness-reported or inherited model + thinkingOption pair into the
   * canonical catalog model ID and thinking level (e.g. splitting an effort-suffixed ID into
   * base model + thinkingOption). Pure; never performs I/O.
   */
  normalizeModelConfig?(
    selection: { model?: string | null; thinkingOption?: string | null },
    catalogModels?: readonly HarnessModel[] | null,
  ): { model?: string; thinkingOption?: string };
  /** Optional: slash commands and skills in `cwd`. `session` is `TranscriptSnapshot.commands`; `remote` = another host. */
  listCommands?(ctx: { cwd: string; host?: HarnessHostContext; session?: readonly HarnessCommand[]; remote?: boolean }): Promise<readonly HarnessCommand[]> | readonly HarnessCommand[];
  /** The text to type instead of a Paseo message that names a listed command in another syntax; `null` keeps it. */
  rewritePrompt?(text: string, discoveredCommands: readonly HarnessCommand[]): string | null;
  /** Optional: classify a user-typed slash command into its behavioral effect, or `null` for non-slash input. */
  classifySlashInput?(
    text: string,
    ctx?: { discoveredCommands?: readonly HarnessCommand[] },
  ): SlashCommandEffect | null;
  /** Optional: inspect whether an interactive terminal panel/overlay is currently open in the pane. */
  inspectTerminalOverlay?(
    target: { paneId: string; terminalId: string; pid?: number },
    ctx: {
      request: BackendRequestFn;
      signal: AbortSignal;
      capabilities?: (paneId?: string) => BackendCapabilities;
      /** Called with the visible screen this inspection read (or `null` when the read failed); lets the core reuse it. */
      onScreen?: (screenText: string | null) => void;
    },
  ): Promise<TerminalOverlayState>;
  /**
   * Optional: pure screen-text check for adapter-specific interactive panel/modal markers
   * (footers, floating frames, split sidebars, pickers) that can coexist with a visible input box.
   * Its presence also declares that this adapter can distinguish open panels from an idle composer
   * when verifying unknown slash commands.
   */
  detectTerminalPanelMarker?(screenText: string): boolean;
  /** Optional: pure count of background shells in the composer footer; `null` = unknown, `0` only when the footer is recognised. */
  parseBackgroundShellCount?(screenText: string): number | null;
  /** Optional: the footer's total when it only names mixed background tasks (the shell count is `null` then); same `null` and `0`. */
  parseBackgroundTaskCount?(screenText: string): number | null;
  /** Optional: local quota cache path and safe passive reader owned by this harness. */
  readonly quotaCache?: QuotaCacheCapability;
  /** Optional: passive subscription quota windows (5h / weekly) surfaced inside Paseo's Context Window (`session.metrics`). */
  readQuota?(ctx: { snapshot: TranscriptSnapshot | null; host?: HarnessHostContext }): Promise<QuotaSnapshot | null> | QuotaSnapshot | null;
  /** Optional: manual-only quota refresh invoked strictly on explicit user RPC request (never polled). */
  refreshQuota?(ctx?: QuotaRefreshContext): Promise<QuotaSnapshot>;
  /** Optional: minimum server-side cooldown between manual quota refreshes, in ms (defaults to 60s). */
  readonly quotaRefreshCooldownMs?: number;
  /** Optional: short hint shown as `{ label: "Quota", value }` in `session.metrics` when no quota data is available. */
  readonly quotaEmptyHint?: string;
  /** Optional: short hint shown as `{ label: "Refresh", value }` beneath active quota rows for manual-refresh harnesses. */
  readonly quotaRefreshHint?: string;
  /** Optional: legacy single-harness quota refresh RPC name routed to this adapter for backwards compatibility. */
  readonly legacyQuotaRefreshRpc?: string;
  /** Optional: arguments that reopen `ref` in a fresh process (in-place restart, R35). Without it the harness can't be restarted from Paseo. */
  resumeArgs?(ref: AgentSessionRef): string[];
  canRequestModel?(model: string): boolean; // Optional: false when a model name read from a transcript may be refused as a request (a gateway's own name).
  /**
   * Optional: cheap check (no round trip) for process `pid`'s input channel state:
   * `"companion"` (or `true`), `"degraded"` (backend fallback without companion), `"readonly"` (or `false`), or null when
   * this host can't tell (e.g. a remote pane).
   */
  inputReachable?(
    pid: number,
    pane?: { paneId: string; terminalId: string; capabilities?: BackendCapabilities },
  ): Promise<InputMode | boolean | null>;
  /**
   * Optional: pure check of whether a previously bound occupant's `instanceId` is provably incompatible
   * with a live `inputMode` (for example, a degraded fallback binding once a companion socket is live).
   * Must return `true` whenever unsure or when the probe could reflect a transient fallback.
   */
  isOccupantInputModeCompatible?(instanceId: string, inputMode: InputMode): boolean;
  /**
   * Optional: a turn Paseo submitted was aborted before the harness recorded it, and the harness may have put the prompt
   * text back into its input box. Clear it only if the box holds exactly `text`; never touch anything else. Called at most
   * once per canceled turn, never retried. "unsupported" = this harness/companion cannot tell (older companion).
   */
  discardRestoredPrompt?(target: InputTarget & { instanceId: string }, text: string, signal?: AbortSignal): Promise<RestoredPromptOutcome>;
  /** P3.5B: sibling sessions whose header names `locator`'s session as their parent (excluding `locator` itself). */
  findForks?(locator: TranscriptLocator, signal?: AbortSignal): Promise<NativeFork[]>;
  /**
   * P3.6: pending approvals/questions plus outcomes after `cursor` (null = from the start). "unsupported" = the
   * companion predates approvals; the session falls back to the terminal-only notice.
   */
  snapshotApprovals?(target: ConfigTarget, cursor: number | null, signal?: AbortSignal, ctx?: ApprovalContext): Promise<ApprovalSnapshot | "unsupported">;
  /** P3.6: decide one pending entry. Never retried: refusals are definite only before the write; after it, "uncertain". */
  resolveApproval?(target: ConfigTarget, id: string, decision: Decision, signal?: AbortSignal, ctx?: ApprovalContext): Promise<ResolveResult>;
  /** Optional: interrupt any pending hook-backed approval(s) for this session via `deny` + `interrupt: true` before Stop falls back to terminal keys. */
  interruptPendingHookApprovals?(target: ConfigTarget, signal?: AbortSignal, ctx?: ApprovalContext): Promise<HookInterruptResult>;
  /** Optional: release pending hook-backed approval(s) for a terminal (e.g. on chat freeze or close). */
  cancelPendingHookApprovals?(terminalId: string, reason: string, action?: "cancelled" | "fallback"): void;
  /** Optional: create a per-runtime synchronous hook approval handler attached to the shared neutral broker. */
  createHookApprovalRuntime?(deps: HookApprovalRuntimeDeps): HookApprovalRuntime;
  /** Optional: sub-agent timeline discovery and read-only subsession support (`session.subsession`). */
  readonly subagents?: SubagentSupport;
}

