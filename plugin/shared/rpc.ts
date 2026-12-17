import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { hookStatusResolutionSchema, observabilityDiagnosticsSchema } from "./observability.js";
import { TerminalOverlayStateSchema } from "./close-panel.js";
import { USAGE_GUARD_DISABLE_RPC_NAME } from "./persisted-names.js";

export * from "./observability.js";
export * from "./session-hooks.js";

/**
 * P3.7 management RPC contracts, shared by server handlers (`server.handle`) and the client (`useRpc`).
 * The client never sends a socket path or backend address: the server resolves backends from the host settings.
 *
 * There is no `mux.agent.start`, and the Mux screen never launches a process: every "New agent" binds a Paseo chat
 * (`agents.create` with the `muxBind` option) to a terminal pane that already exists, or to one `mux.pane.create` or
 * `mux.workspace.create` just opened. A plugin RPC can't create the chat itself, because the plugin SDK has no
 * agent-import call.
 */

export const agentStatusSchema = z.enum(["idle", "working", "blocked", "done", "unknown"]);
export type PaneAgentStatus = z.infer<typeof agentStatusSchema>;

export const inputModeSchema = z.enum(["companion", "degraded", "readonly"]);
export type InputMode = z.infer<typeof inputModeSchema>;

/** Display-only summary of the longest-running descendant subprocess under a local agent PID. */
export const blockingSubprocessSchema = z.object({
  /** Short sanitized command label (e.g. `npm test`), never raw paths or secrets. */
  command: z.string().min(1).max(80),
  /** Elapsed wall-clock runtime in seconds, or null when unavailable. */
  elapsedSec: z.number().int().nonnegative().nullable(),
});
export type BlockingSubprocess = z.infer<typeof blockingSubprocessSchema>;

export const backendKindSchema = z.enum(["herdr-core", "tmux", "rex"]);
export type BackendKind = z.infer<typeof backendKindSchema>;

/** True when a backend supports interactive CLI terminal attach (`BackendCapabilities.terminalAttach`). */
export function backendSupportsTerminalAttach(backend: BackendKind | null | undefined): boolean {
  return backend === "herdr-core" || backend === "tmux";
}

export const backendModeSchema = z.enum(["auto", "herdr-core", "tmux", "rex"]);
export type BackendModeWire = z.infer<typeof backendModeSchema>;

export const launchBackendSchema = z.enum(["auto", "herdr-core", "rex", "tmux"]);
export type LaunchBackendWire = z.infer<typeof launchBackendSchema>;

export const backendHealthReasonSchema = z.enum(["ready", "not_installed", "not_running", "failed"]);
export type BackendHealthReason = z.infer<typeof backendHealthReasonSchema>;

export const backendsHealthSchema = z.object({
  mode: backendModeSchema,
  herdrCore: z.object({
    enabled: z.boolean(),
    available: z.boolean(),
    /** Structured probe outcome from the driver; omitted by older daemons. */
    reason: backendHealthReasonSchema.optional(),
    /** True when the user explicitly configured this backend (single-backend mode, path, default launch, or HC_SOCKET). */
    configured: z.boolean().optional(),
    /** True when this backend was reachable at least once during the current plugin run. */
    wasAvailable: z.boolean().optional(),
    version: z.string().nullable().default(null),
    terminals: z.number().int().nonnegative().default(0),
    /** Cached remote live terminal count when known; omitted when unknown. */
    remoteTerminals: z.number().int().nonnegative().optional(),
    error: z.string().nullable().default(null),
  }).optional(),
  tmux: z.object({
    enabled: z.boolean(),
    available: z.boolean(),
    /** Structured probe outcome from the driver; omitted by older daemons. */
    reason: backendHealthReasonSchema.optional(),
    /** True when the user explicitly configured this backend (single-backend mode or default launch backend). */
    configured: z.boolean().optional(),
    /** True when this backend was reachable at least once during the current plugin run. */
    wasAvailable: z.boolean().optional(),
    version: z.string().nullable().default(null),
    sessions: z.number().int().nonnegative().default(0),
    error: z.string().nullable().default(null),
  }),
  rex: z.object({
    enabled: z.boolean(),
    available: z.boolean(),
    /** Structured probe outcome from the driver; omitted by older daemons. */
    reason: backendHealthReasonSchema.optional(),
    /** True when the user explicitly configured this backend (single-backend mode, binary path, or default launch backend). */
    configured: z.boolean().optional(),
    /** True when this backend was reachable at least once during the current plugin run. */
    wasAvailable: z.boolean().optional(),
    version: z.string().nullable().default(null),
    sessions: z.number().int().nonnegative().default(0),
    /** Cached remote session count when known; omitted when unknown. */
    remoteSessions: z.number().int().nonnegative().optional(),
    error: z.string().nullable().default(null),
  }).optional(),
});
export type BackendsHealth = z.infer<typeof backendsHealthSchema>;

/**
 * Currently enabled and healthy backends eligible as launch targets, in canonical priority order
 * (`herdr-core` > `rex` > `tmux`).
 */
export function availableLaunchBackends(backends: BackendsHealth | undefined): BackendKind[] {
  if (!backends) return [];
  const out: BackendKind[] = [];
  if (backends.herdrCore?.enabled && backends.herdrCore.available) out.push("herdr-core");
  if (backends.rex?.enabled && backends.rex.available) out.push("rex");
  if (backends.tmux.enabled && backends.tmux.available) out.push("tmux");
  return out;
}

export const connectionSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("connected"),
    version: z.string(),
  }),
  z.object({ status: z.literal("unavailable"), error: z.string() }),
]);
export type MuxConnection = z.infer<typeof connectionSchema>;

export const overviewPendingDecisionSchema = z.object({
  kind: z.enum(["approval", "question"]),
  summary: z.string().max(200),
  observedAt: z.string().max(40),
});
export type OverviewPendingDecision = z.infer<typeof overviewPendingDecisionSchema>;

export const overviewLastReplySchema = z.object({
  text: z.string().max(200),
  at: z.string().max(40).nullable(),
});
export type OverviewLastReply = z.infer<typeof overviewLastReplySchema>;

export const paneCloseSessionRefSchema = z.object({
  kind: z.string().min(1).max(64),
  value: z.string().min(1).max(1024),
});
export type PaneCloseSessionRef = z.infer<typeof paneCloseSessionRefSchema>;

export const paneCloseIdentitySchema = z.object({
  plain: z.boolean(),
  agentKind: z.string().max(80).nullable().optional(),
  sessionRef: paneCloseSessionRefSchema.nullable().optional(),
  isShell: z.boolean().optional(),
  program: z.string().max(80).nullable().optional(),
  pid: z.number().int().positive().nullable().optional(),
  processInstanceId: z.string().max(160).nullable().optional(),
  shellPid: z.number().int().positive().nullable().optional(),
  shellInstanceId: z.string().max(160).nullable().optional(),
});
export type PaneCloseIdentity = z.infer<typeof paneCloseIdentitySchema>;

export const overviewAgentSchema = z.object({
  /** Which backend owns this pane; absent when the id belongs to none (tests). */
  backend: backendKindSchema.optional(),
  terminalId: z.string(),
  paneId: z.string(),
  /** The backend agent name (`paseo-xxxxxx` for agents launched from Paseo), if any. */
  name: z.string().nullable(),
  /** Terminal title as reported by the backend (often the harness prompt plus the conversation title), if any. */
  title: z.string().nullable(),
  /** The backend agent kind, e.g. `pi`. */
  kind: z.string().nullable(),
  /** Harness label when a registered harness owns this kind, e.g. `Pi`; else null. */
  harness: z.string().nullable(),
  /** Paseo provider id when a registered harness owns this kind, e.g. `mux-pi`; else null. */
  provider: z.string().nullable(),
  status: agentStatusSchema,
  cwd: z.string().nullable(),
  /** The Paseo agent already bound to this terminal on this target, if any. */
  paseoAgentId: z.string().nullable(),
  /**
   * Other live chats bound to the same terminal (F4): the newest chat owns the row, and the
   * client may archive these duplicates. The server never archives from a read RPC.
   */
  duplicateChatIds: z.array(z.string()).default([]),
  attachCommand: z.string(),
  /**
   * Runs the attach without a shell (absolute backend CLI path + args), for a Paseo terminal. Null when the
   * daemon can't find the backend's CLI on PATH, or the backend has no attach command (Rex).
   */
  attach: z.object({ command: z.string(), args: z.array(z.string()) }).nullable(),
  /** Whether the process has its input endpoint (companion); false = degraded or read-only; null = not known. */
  inputReady: z.boolean().nullable(),
  /**
   * Input channel state for companion-backed harnesses:
   * - `"companion"`: in-process companion socket is reachable (full draft/dialog guards and live configure).
   * - `"degraded"`: companion socket is absent; falling back to backend keystroke delivery (no draft/dialog guards).
   * - `"readonly"`: neither companion nor backend fallback is available.
   * - `null`: not applicable or check failed.
   */
  inputMode: inputModeSchema.nullable().default(null),
  /** An in-place restart (same pane and session) is possible for this harness and agent. */
  canRestart: z.boolean(),
  /**
   * Everything below is defaulted: a daemon that predates it omits it, and the overview still parses (the client then
   * shows no time or pane number for that agent; it never invents one).
   */
  /** The backend's 1-based pane number within its tab (position in `pane.list` when the backend sends no number); null when unknown. */
  paneNumber: z.number().int().nullable().default(null),
  /** The pane's own name when the user gave it one in the backend; null otherwise. */
  paneLabel: z.string().max(200).nullable().default(null),
  /**
   * True for a pane with no detected agent: a plain shell or any other program. Such a row has no agent status (its `status`
   * is `unknown` and the client does not show it), no transcript facts and no restart; it can be opened in a terminal.
   */
  plain: z.boolean().default(false),
  /** Plain panes only: the foreground program's name (`zsh`, `vim`); null when the backend didn't say, and for an agent. */
  program: z.string().max(80).nullable().default(null),
  /** Plain panes only: the foreground program is an interactive command shell. */
  isShell: z.boolean().default(false),
  /** ISO. Newest of the transcript's last message, the session file's mtime, and the Paseo chat's last activity. */
  lastActivityAt: z.string().max(40).nullable().default(null),
  lastActivitySource: z.enum(["transcript", "session-file", "chat"]).nullable().default(null),
  /** ISO. When the plugin saw the status or `state_change_seq` change; a lower bound unless `stateChangedExact`. */
  stateChangedAt: z.string().max(40).nullable().default(null),
  /** False = the plugin has only watched since `stateChangedAt`, so the real change was at or before it. */
  stateChangedExact: z.boolean().default(false),
  stateChangeSeq: z.number().int().nonnegative().default(0),
  /** ISO, from the session file's header. */
  sessionStartedAt: z.string().max(40).nullable().default(null),
  /** ISO, from the newest assistant message in the transcript. */
  lastAssistantAt: z.string().max(40).nullable().default(null),
  /** `provider/id` as the harness recorded it. */
  model: z.string().max(200).nullable().default(null),
  /**
   * Prompt-cache estimate. Present only for a model whose provider prefix is `anthropic/`; null for any other or unknown
   * model. `anchorAt` is the last API request (newest of the last assistant and user/tool-result message), null when the
   * transcript gave no message time. `ttlKnown` is false unless the harness config proves 1-hour retention.
   */
  cache: z.object({
    provider: z.literal("anthropic"),
    anchorAt: z.string().max(40).nullable(),
    ttlSec: z.number().int().positive(),
    ttlKnown: z.boolean(),
  }).nullable().default(null),
  /** True when the agent finished a turn while the user was not viewing this pane or its chat. */
  finishedUnseen: z.boolean().default(false),
  /**
   * Remote panes only: the native session the backend reports for the pane's agent, so the screen can tell a remote
   * chat bound to this conversation from one left over from an earlier one. Null for local panes, plain panes, and
   * when the backend didn't say.
   */
  sessionRef: z.object({ kind: z.string(), value: z.string() }).nullable().default(null),
  /** Display-only longest-running descendant subprocess for a local Working agent; never used for control decisions. */
  blockingSubprocess: blockingSubprocessSchema.nullable().default(null),
  /** Display-only summary of the active pending approval/question from a bound session's ApprovalController; never triggers screen reads or actions. */
  pendingDecision: overviewPendingDecisionSchema.nullable().default(null),
  /** Display-only single-line excerpt of the latest assistant text reply from the local transcript; null when unavailable or unreadable. */
  lastReply: overviewLastReplySchema.nullable().default(null),
  /** Active foreground PID (or shell PID) when sampled for this overview snapshot; display-only in Details. */
  pid: z.number().int().positive().nullable().optional(),
  /** Controlling TTY device path when sampled for this overview snapshot; display-only in Details. */
  tty: z.string().max(120).nullable().optional(),
  /** Local pane identity snapshot for live pre-close verification; omitted for remote panes and older daemons. */
  closeIdentity: paneCloseIdentitySchema.nullable().optional(),
  /** Non-blocking interactive terminal panel/overlay state from an active connected session; omitted when closed or by older daemons. */
  terminalOverlay: TerminalOverlayStateSchema.optional(),
});
export type OverviewAgent = z.infer<typeof overviewAgentSchema>;

export const overviewTabSchema = z.object({
  tabId: z.string(),
  number: z.number().int(),
  label: z.string(),
  focused: z.boolean(),
  status: agentStatusSchema,
  agents: z.array(overviewAgentSchema),
});
export type OverviewTab = z.infer<typeof overviewTabSchema>;

export const overviewWorkspaceSchema = z.object({
  /** Which backend owns this workspace; absent when the id belongs to none (tests). */
  backend: backendKindSchema.optional(),
  workspaceId: z.string(),
  number: z.number().int(),
  label: z.string(),
  focused: z.boolean(),
  /** cwd of the workspace's first pane; null when the backend reports none. */
  cwd: z.string().nullable(),
  status: agentStatusSchema,
  tabs: z.array(overviewTabSchema),
});
export type OverviewWorkspace = z.infer<typeof overviewWorkspaceSchema>;

/**
 * State of an adapter's input companion file. `unknown` means the check itself
 * threw (for example an unreadable extensions directory); `path` is where the check looked, when known.
 */
export const companionStatusSchema = z.object({
  state: z.enum(["current", "outdated", "missing", "foreign", "unknown"]),
  path: z.string().optional(),
});
export type CompanionStatus = z.infer<typeof companionStatusSchema>;

export const companionReloadResultSchema = z.object({
  status: z.enum(["reloaded", "skipped", "failed"]),
  reason: z.string().optional(),
});
export type CompanionReloadResult = z.infer<typeof companionReloadResultSchema>;

export const muxCompanionResultSchema = companionStatusSchema.extend({
  reload: companionReloadResultSchema.optional(),
});
export type MuxCompanionResult = z.infer<typeof muxCompanionResultSchema>;

/**
 * Paseo ToS safety check: Paseo's daemon enables usage polling by default (`daemon.usage.enabled !== false`),
 * which reads local agent OAuth credentials. Safe only when explicitly set to `false` in `$PASEO_HOME/config.json`.
 */
export const paseoUsageGuardSchema = z.object({
  configPath: z.string(),
  usageEnabled: z.union([z.boolean(), z.literal("default")]),
  safe: z.boolean(),
  warning: z.string().nullable().default(null),
});
export type PaseoUsageGuard = z.infer<typeof paseoUsageGuardSchema>;

export const usageGuardDisableRefusalReasonSchema = z.enum([
  "invalid_json",
  "invalid_root",
  "invalid_daemon",
  "invalid_usage",
  "not_a_file",
]);
export type UsageGuardDisableRefusalReason = z.infer<typeof usageGuardDisableRefusalReasonSchema>;

export const usageGuardDisableResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("updated"),
    configPath: z.string(),
    backupPath: z.string().nullable(),
    created: z.boolean(),
    restartRequired: z.literal(true),
    guard: paseoUsageGuardSchema,
  }),
  z.object({
    status: z.literal("already_disabled"),
    configPath: z.string(),
    backupPath: z.null(),
    created: z.literal(false),
    restartRequired: z.boolean(),
    guard: paseoUsageGuardSchema,
  }),
  z.object({
    status: z.literal("refused"),
    configPath: z.string(),
    backupPath: z.null(),
    reason: usageGuardDisableRefusalReasonSchema,
    message: z.string(),
    guard: paseoUsageGuardSchema,
  }),
]);
export type UsageGuardDisableResult = z.infer<typeof usageGuardDisableResultSchema>;

/**
 * Explicitly disable Paseo daemon usage polling (`daemon.usage.enabled = false`) in `$PASEO_HOME/config.json`.
 * Invoked only on an explicit user click; never called automatically. Backs up an existing valid file before
 * writing atomically, preserves all unrelated keys, and refuses to modify unparseable or non-object configs.
 */
export const muxUsageGuardDisableRpc = defineRpc({
  name: USAGE_GUARD_DISABLE_RPC_NAME,
  input: z.object({}),
  output: usageGuardDisableResultSchema,
});

export const muxOverviewOutputSchema = z.object({
  piEnabled: z.boolean(),
  connection: connectionSchema,
  /**
   * Pi input companion install state; the client warns on anything but `current` while Pi is enabled.
   * The server always sends it. The client parses every overview against this schema, so a field the running daemon
   * lacks fails the whole call unless it is optional or defaulted. Only `companion`, `serverNow`, `statePollMs`, each
   * agent's `duplicateChatIds` and each agent's time, pane, model and cache fields are tolerant here (a daemon without
   * them still shows the overview, without a banner, duplicate cleanup or times);
   * any other newer required field still breaks a client against an older daemon.
   */
  companion: companionStatusSchema.optional(),
  /** Per-adapter companion install states, keyed by adapter id (for adapters that use a companion). */
  companions: z.record(z.string(), companionStatusSchema).optional(),
  /** Per-adapter enable flags keyed by adapter id. */
  enabledHarnesses: z.record(z.string(), z.boolean()).optional(),
  /** Paseo ToS safety check for `daemon.usage.enabled` in `$PASEO_HOME/config.json`. */
  paseoUsageGuard: paseoUsageGuardSchema.optional(),
  /** Per-backend health (herdr-core, Rex, tmux) under the configured `backendMode`. */
  backends: backendsHealthSchema.optional(),
  /** Configured default target backend for new panes/workspaces (effective only when `backendMode === "auto"`). */
  defaultLaunchBackend: launchBackendSchema.optional(),
  /** ISO, the daemon's clock when it built this answer; the client corrects its own clock skew with it. */
  serverNow: z.string().optional(),
  /** How often the plugin samples the backend for state changes; state times are only accurate to about this. */
  statePollMs: z.number().int().optional(),
  /** Empty when the connection is unavailable. */
  workspaces: z.array(overviewWorkspaceSchema),
  /** Linking the backend agents to Paseo chats failed; agents still show, but "Open chat" may be missing. */
  chatError: z.string().nullable(),
});
export type MuxOverview = z.infer<typeof muxOverviewOutputSchema>;

export const muxOverviewRpc = defineRpc({
  name: "mux.overview",
  input: z.object({
    /**
     * A read-only check: don't start the state poll and don't reconnect bound chats. The archive re-check sets it,
     * so tapping a button has no side effects. (Named for the retired backend auto-start; kept for wire compatibility.)
     */
    noAutoStart: z.boolean().optional(),
  }),
  output: muxOverviewOutputSchema,
});

/**
 * Live overview push subscription: pushes an initial snapshot on subscribe and coalesced updates whenever
 * backend, chat, settings, unseen, or periodically reconciled overview state changes (suppressing redundant
 * unchanged pushes while idle). Holds the server's state-poll lease for the lifetime of the subscription
 * instead of relying on periodic `mux.overview` polling.
 */
export const muxOverviewSub = defineSubscription({
  name: "mux.overview.subscribe",
  input: z.object({
    /** Optional per-client identifier used to enforce per-client subscription caps on the server. */
    clientId: z.string().min(1).max(128).optional(),
  }),
  event: muxOverviewOutputSchema,
});

/**
 * Installed backend and agent CLI versions (`--version` / `-V` first trimmed line, capped to 120 chars;
 * `null` when the binary is absent, fails, or times out). Collected independently of live daemon health
 * so bug reports still include installed CLI versions when a backend server is stopped or unreachable.
 */
export const cliVersionsSchema = z.object({
  paseo: z.string().nullable().optional(),
  backends: z.object({
    herdrCore: z.string().nullable(),
    rex: z.string().nullable(),
    tmux: z.string().nullable(),
  }),
  agents: z.record(z.string(), z.string().nullable()),
});
export type CliVersions = z.infer<typeof cliVersionsSchema>;

export const compatWarningReasonSchema = z.enum(["older", "major-mismatch", "unparsable"]);
export type CompatWarningReason = z.infer<typeof compatWarningReasonSchema>;

/** Non-blocking upstream dependency version drift warning surfaced in `mux.diagnostics`. */
export const compatWarningSchema = z.object({
  /** Dependency identifier (`"herdrCore"`, `"rex"`, `"tmux"`, `"paseo"`, or an adapter id). */
  dependency: z.string().min(1).max(64),
  /** Verified baseline version maintained in `server/compat.ts` or the adapter declaration. */
  baseline: z.string().min(1).max(40),
  /** Sanitized detected version string. */
  detected: z.string().min(1).max(120),
  reason: compatWarningReasonSchema,
  message: z.string().min(1).max(240),
});
export type CompatWarning = z.infer<typeof compatWarningSchema>;

export const sessionHookStateSchema = z.enum(["not_installed", "current", "outdated", "unknown"]);
export type SessionHookState = z.infer<typeof sessionHookStateSchema>;

/** Per-adapter optional session hook inspection status surfaced in `mux.diagnostics`. */
export const sessionHookStatusSchema = z.object({
  state: sessionHookStateSchema,
  /** False when the agent's config directory does not exist (no install prompt should be shown). */
  available: z.boolean(),
});
export type SessionHookStatus = z.infer<typeof sessionHookStatusSchema>;

/**
 * Privacy-safe aggregate counters from tmux hook-vs-screen shadow comparison (pure integer counts only;
 * never carries commands, prompts, paths, pane IDs, or session IDs).
 */
export const hookStatusComparisonSchema = z.object({
  totalObservations: z.number().int().nonnegative().optional(),
  comparedSamples: z.number().int().nonnegative().optional(),
  agreementRateBps: z.number().int().min(0).max(10000).optional(),
  agreementRatePct: z.number().int().min(0).max(100).optional(),
  agreements: z.number().int().nonnegative(),
  noData: z.number().int().nonnegative(),
  transientSkew: z.number().int().nonnegative(),
  knownDivergences: z.object({
    /** Hook still reports `blocked` (`PermissionRequest`) while screen is `working` (command running before `PostToolUse`). */
    postApprovalRunning: z.number().int().nonnegative(),
  }),
  disagreements: z.object({
    total: z.number().int().nonnegative(),
    hookBlockedScreenIdle: z.number().int().nonnegative(),
    hookWorkingScreenIdle: z.number().int().nonnegative(),
    hookWorkingScreenBlocked: z.number().int().nonnegative(),
    hookIdleScreenWorking: z.number().int().nonnegative(),
    hookIdleScreenBlocked: z.number().int().nonnegative(),
    other: z.number().int().nonnegative(),
  }),
});
export type HookStatusComparison = z.infer<typeof hookStatusComparisonSchema>;

/**
 * Privacy-safe aggregate counters from the synchronous hook decision broker (pure integer counts only;
 * never carries commands, tool inputs, prompts, paths, pane IDs, or session IDs).
 */
export const hookDecisionStatsSchema = z.object({
  active: z.number().int().nonnegative(),
  admitted: z.number().int().nonnegative(),
  allowed: z.number().int().nonnegative(),
  denied: z.number().int().nonnegative(),
  fallbacks: z.number().int().nonnegative(),
  cancelled: z.number().int().nonnegative(),
  expired: z.number().int().nonnegative(),
  disconnected: z.number().int().nonnegative(),
  uncertain: z.number().int().nonnegative(),
  capacityRejected: z.number().int().nonnegative(),
});
export type HookDecisionStats = z.infer<typeof hookDecisionStatsSchema>;

/**
 * Everything a bug report needs from the daemon side, and nothing else: no prompts, titles, folders,
 * transcript text, environment values or file contents. The server builds it from an allowlist
 * (`server/diagnostics.ts`), and the schema strips any other key.
 */
export const diagnosticsSchema = z.object({
  /** `version` in the plugin's package.json. */
  pluginVersion: z.string(),
  /** Daemon Node.js runtime version (`process.version`), omitted by older daemons. */
  nodeVersion: z.string().nullable().optional(),
  piEnabled: z.boolean(),
  /** Per-adapter enable flags keyed by adapter id. */
  enabledHarnesses: z.record(z.string(), z.boolean()).optional(),
  backend: z.object({
    connected: z.boolean(),
    /** The answering backends and their versions; null when none could be reached. */
    version: z.string().nullable(),
    /** Why no backend was reachable or the panes couldn't be listed (cut to 300 characters); null when fine. */
    error: z.string().nullable(),
  }),
  companion: companionStatusSchema,
  /** Per-adapter companion install states, keyed by adapter id. */
  companions: z.record(z.string(), companionStatusSchema).optional(),
  /** Per-adapter optional session hook states, keyed by adapter id (deduplicated across backends). */
  sessionHooks: z.record(z.string(), sessionHookStatusSchema).optional(),
  /** Paseo ToS safety check for `daemon.usage.enabled` in `$PASEO_HOME/config.json`. */
  paseoUsageGuard: paseoUsageGuardSchema.optional(),
  /** Per-backend health (herdr-core, Rex, tmux). */
  backends: backendsHealthSchema.optional(),
  /** Installed backend & agent CLI versions (`--version` / `-V`), independent of live daemon connectivity. */
  cliVersions: cliVersionsSchema.optional(),
  /** Non-blocking compatibility warnings when detected upstream versions drift from verified baselines. */
  compatWarnings: z.array(compatWarningSchema).optional(),
  /** Optional tmux-only hook-vs-screen shadow comparison counters (omitted when zero samples recorded). */
  hookStatusComparison: hookStatusComparisonSchema.optional(),
  /** Optional opt-in hook-first status path & fallback-reason counters (omitted when zero evaluations recorded). */
  hookStatusResolution: hookStatusResolutionSchema.optional(),
  /** Optional synchronous hook approval decision counters (omitted when all counters are zero). */
  hookDecisions: hookDecisionStatsSchema.optional(),
  /** Optional privacy-safe observability counters and bounded summaries (omitted when empty). */
  observability: observabilityDiagnosticsSchema.optional(),
  agents: z.array(z.object({
    paneId: z.string(),
    inputReady: z.boolean().nullable(),
    inputMode: inputModeSchema.nullable().optional(),
    blockingSubprocess: blockingSubprocessSchema.optional(),
    agent: z.string().nullable().optional(),
    status: z.string().optional(),
    plain: z.boolean().optional(),
    pid: z.number().int().positive().nullable().optional(),
    tty: z.string().nullable().optional(),
    finishedUnseen: z.boolean().optional(),
    sessionRefLayer: z.string().nullable().optional(),
  })),
  counts: z.object({
    agents: z.number().int(),
    inputReady: z.number().int(),
    degraded: z.number().int().optional(),
    readOnly: z.number().int(),
    /** Agents whose input readiness isn't known (not a Pi agent, or the check failed). */
    unknown: z.number().int(),
  }),
});
export type Diagnostics = z.infer<typeof diagnosticsSchema>;

export const muxDiagnosticsRpc = defineRpc({
  name: "mux.diagnostics",
  input: z.object({}),
  output: diagnosticsSchema,
});

/** Restart an idle agent in place (same pane and session) so it loads its input companion (R35). */
export const muxAgentRestartRpc = defineRpc({
  name: "mux.agent.restart",
  input: z.object({ terminalId: z.string(), paneId: z.string() }),
  output: z.object({ pid: z.number().int() }),
});

/**
 * The client created a chat bound to an existing agent (`muxBind`) and Paseo is now listening: send its
 * earlier conversation. Paseo drops rows a provider sends before it subscribes to a created chat.
 */
export const muxChatReadyRpc = defineRpc({
  name: "mux.chat.ready",
  input: z.object({ terminalId: z.string() }),
  output: z.object({ flushed: z.number().int() }),
});

export const reconnectSkipReasonSchema = z.enum([
  "already_connected",
  "in_flight",
  "cooldown",
  "backend_unavailable",
  "pane_unavailable",
  "reload_failed",
  "stopped",
]);
export type ReconnectSkipReason = z.infer<typeof reconnectSkipReasonSchema>;

/**
 * Reconnect stale non-archived `mux-*` Paseo chats whose backing terminal/agent is still live,
 * using `paseo.agents.ref(id).reload()` so Paseo reopens `session.open("replay")`, reconciles
 * missed transcript rows, and resumes live tailing with zero user prompt.
 */
export const muxChatReconnectRpc = defineRpc({
  name: "mux.chat.reconnect",
  input: z.object({
    agentId: z.string().min(1).optional(),
    /** Explicit user click: bypasses per-agent cooldown while still enforcing archived/live/active/single-flight guards. */
    force: z.boolean().optional(),
  }),
  output: z.object({
    reconnected: z.array(z.string()),
    skipped: z.array(z.string()),
    /**
     * Optional per-agent reason why an id in `skipped` was not reconnected.
     * Omitted when no chat was skipped (and absent from older daemons).
     */
    skipReasons: z.record(z.string(), reconnectSkipReasonSchema).optional(),
  }),
});

/**
 * Archive the duplicate chats the user was shown for one terminal, after the server re-reads the owner chat
 * (compare-and-archive): nothing is archived unless `ownerId` is still the terminal's owner, and only ids that are
 * still its live duplicates are. Never starts the backend. Archived chats stay restorable from Paseo's archive.
 * The server's check and its archive calls are separate steps, so a reply that lands between them still wins.
 */
export const muxDuplicatesArchiveRpc = defineRpc({
  name: "mux.duplicates.archive",
  input: z.object({ terminalId: z.string(), paneId: z.string(), ownerId: z.string(), ids: z.array(z.string()) }),
  output: z.object({
    /** Why nothing was archived; null when the check passed (individual archives may still have failed). */
    skip: z.enum(["agent-gone", "owner-changed", "none-left"]).nullable(),
    archived: z.array(z.string()),
    /** Reasons for the ids whose archive call rejected. */
    failures: z.array(z.object({ id: z.string(), error: z.string() })),
  }),
});

/** A command a Paseo terminal can run without a shell. */
export const attachSpecSchema = z.object({ command: z.string(), args: z.array(z.string()) });

export const muxWorkspaceCreateRpc = defineRpc({
  name: "mux.workspace.create",
  input: z.object({
    cwd: z.string().trim().min(1, "Enter a folder path"),
    label: z.string().trim().max(80).optional(),
    /** Target backend (`"auto"` uses priority order; a specific backend fails cleanly without fallback). */
    backend: launchBackendSchema.optional(),
  }),
  output: z.object({
    workspaceId: z.string(),
    label: z.string(),
    cwd: z.string(),
    /** The new workspace's first pane (a plain shell); absent from a daemon that predates it. */
    paneId: z.string().optional(),
    terminalId: z.string().optional(),
    /** The backend's attach argv for the first pane, to open it as a Paseo terminal; null when the backend has none or its CLI isn't on PATH. */
    attach: attachSpecSchema.nullable().optional(),
  }),
});

/**
 * Open a new backend tab (one empty shell pane) in an existing workspace. It never starts a program in the pane; the client
 * opens the pane as a Paseo terminal.
 */
export const muxPaneCreateRpc = defineRpc({
  name: "mux.pane.create",
  input: z.object({ workspaceId: z.string().min(1) }),
  output: z.object({
    workspaceId: z.string(),
    tabId: z.string(),
    paneId: z.string(),
    /** Which backend owns this pane; absent when the id belongs to none (tests). */
  backend: backendKindSchema.optional(),
  terminalId: z.string(),
    /** The new pane's folder as the backend reports it; null when it doesn't. */
    cwd: z.string().nullable(),
    /** The backend's attach argv for the new pane, so the client can open it as a Paseo terminal; null when unavailable. */
    attach: attachSpecSchema.nullable().optional(),
  }),
});

/**
 * Close a local backend pane (terminating its process) and optionally archive any unarchived
 * Paseo `mux-*` chats bound to that terminal.
 */
export const muxPaneCloseRpc = defineRpc({
  name: "mux.pane.close",
  input: z.object({
    terminalId: z.string().min(1),
    paneId: z.string().min(1),
    archiveChat: z.boolean().optional(),
    expected: paneCloseIdentitySchema.optional(),
    confirmUnverified: z.boolean().optional(),
  }),
  output: z.object({
    closed: z.boolean(),
    status: z.enum(["closed", "changed", "unverified"]).optional(),
    reason: z.string().optional(),
    archived: z.array(z.string()),
    archiveFailures: z.array(z.object({ id: z.string(), error: z.string() })),
  }),
});

export const folderSourceSchema = z.enum(["backend", "paseo", "filesystem"]);
export type FolderSource = z.infer<typeof folderSourceSchema>;
export const folderSuggestionSchema = z.object({ path: z.string(), source: folderSourceSchema });
export type FolderSuggestion = z.infer<typeof folderSuggestionSchema>;

/**
 * Folder autocomplete for the Mux screen's folder fields. The daemon host owns the filesystem and the
 * home directory, so the client asks here (it also uses `resolved` to turn `~/x` into an absolute path).
 */
export const muxFoldersSuggestRpc = defineRpc({
  name: "mux.folders.suggest",
  input: z.object({ query: z.string().max(4096) }),
  output: z.object({
    /** Absolute, normalised form of the query (`~` expanded); null when it isn't an absolute path. */
    resolved: z.string().nullable(),
    folders: z.array(folderSuggestionSchema),
  }),
});

export const quotaWindowSchema = z.object({
  usedPercent: z.number().min(0).max(100),
  resetsAt: z.number().int().positive().optional(),
  label: z.string().max(120).optional(),
});
export type QuotaWindowWire = z.infer<typeof quotaWindowSchema>;

export const quotaGroupSchema = z.object({
  label: z.string().min(1).max(120),
  fiveHour: quotaWindowSchema.optional(),
  weekly: quotaWindowSchema.optional(),
});
export type QuotaGroupWire = z.infer<typeof quotaGroupSchema>;

/**
 * The input companion (today only Pi's): read its status, install/replace it, or reload a running local agent so it
 * picks up the installed companion. When `target` is supplied with `install`, `replace`, or `reload` and the file is
 * current, the daemon attempts a safe in-place reload of that local idle pane and reports the outcome in `reload`.
 */
export const muxCompanionRpc = defineRpc({
  name: "mux.companion",
  input: z.object({
    action: z.enum(["status", "install", "replace", "reload"]),
    target: z.object({
      terminalId: z.string().min(1),
      paneId: z.string().min(1),
    }).optional(),
  }),
  output: muxCompanionResultSchema,
});

export const quotaSnapshotSchema = z.object({
  fiveHour: quotaWindowSchema.optional(),
  weekly: quotaWindowSchema.optional(),
  groups: z.array(quotaGroupSchema).optional(),
  updatedAt: z.string().optional(),
});
export type QuotaSnapshotWire = z.infer<typeof quotaSnapshotSchema>;

/**
 * Manual-only quota refresh for a harness adapter exposing `refreshQuota` (never called on timers or startup).
 * When `adapterId` is omitted, targets the single registered adapter with manual quota refresh support.
 */
export const muxQuotaRefreshRpc = defineRpc({
  name: "mux.quota.refresh",
  input: z.object({
    adapterId: z.string().min(1).optional(),
  }),
  output: quotaSnapshotSchema,
});

/**
 * Backwards-compatible 1-version alias for `mux.quota.refresh` targeting Antigravity.
 * New callers should use `muxQuotaRefreshRpc` (`mux.quota.refresh`).
 */
export const muxQuotaRefreshAgyRpc = defineRpc({
  name: "mux.quota.refresh-agy",
  input: z.object({}),
  output: quotaSnapshotSchema,
});

/** Legacy single-harness quota refresh RPC aliases exported neutrally for server registration. */
export const legacyQuotaRefreshRpcs = [muxQuotaRefreshAgyRpc] as const;

/**
 * Mark a pane or its bound Paseo chat as seen (clearing `finishedUnseen`), and optionally maintain an
 * active-viewer lease while the user is viewing that chat so completions during active viewing are not marked unseen.
 */
export const muxPaneSeenRpc = defineRpc({
  name: "mux.pane.seen",
  input: z.object({
    terminalId: z.string().min(1).optional(),
    agentId: z.string().min(1).optional(),
    viewing: z.boolean().optional(),
    viewerId: z.string().min(1).max(64).optional(),
    /** Per-viewer counter, increasing with every message; lets the daemon drop a lease message handled out of order. */
    seq: z.number().int().nonnegative().optional(),
    /**
     * Optional hint from a cross-host viewer that the remote chat is currently idle/settled while being viewed,
     * allowing an observer daemon whose `statePoll` paused to advance a stale `working` baseline without firing a false dot.
     */
    settled: z.boolean().optional(),
  }),
  output: z.object({
    cleared: z.boolean(),
  }),
});

/**
 * Connection-bound active-viewer lease subscription replacing the 20 s `mux.pane.seen` heartbeat.
 * Clears `finishedUnseen` for the target pane/chat on subscribe and holds the lease until released
 * or the client disconnects (`context.signal` abort).
 */
export const muxPaneViewingSub = defineSubscription({
  name: "mux.pane.viewing",
  input: z.object({
    terminalId: z.string().min(1).optional(),
    agentId: z.string().min(1).optional(),
    settled: z.boolean().optional(),
    /** Optional per-client identifier used to enforce per-client subscription caps on the server. */
    clientId: z.string().min(1).max(128).optional(),
  }),
  event: z.object({
    cleared: z.boolean(),
  }),
});

export const rexStatusSchema = z.object({
  /** Auto-discovered or explicitly configured `rex` CLI path (home-abbreviated with `~`), or null if not found. */
  resolvedPath: z.string().nullable(),
  /** Version reported by `rex --autostart=false version` (never auto-starts a Rex server), or null if unavailable. */
  version: z.string().nullable(),
});
export type RexStatus = z.infer<typeof rexStatusSchema>;

/** Probe the resolved `rex` CLI path and version without starting a Rex server (for Mux Settings feedback). */
export const muxRexStatusRpc = defineRpc({
  name: "mux.rex.status",
  input: z.object({}),
  output: rexStatusSchema,
});

export * from "./resync.js";
export * from "./close-panel.js";
