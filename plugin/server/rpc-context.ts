import type { BackendCapabilities, BackendRequestFn } from "./backend/pane-backend.js";
import type { ProcessIdentityReadOptions } from "./backend/process-instance.js";
import type { PluginHandlerContext, PluginNotifications } from "@getpaseo/plugin/server";
import type { BlockingSubprocess, CliVersions, CompanionStatus, HookDecisionStats, HookStatusComparison, HookStatusResolution, ObservabilityDiagnostics, PaseoUsageGuard, UsageGuardDisableResult } from "../shared/rpc.js";
import type { BackendMode, LaunchBackend } from "../shared/settings.js";
import type { restartAgent } from "./restart.js";
import type { BoundSessions, OpenSessions } from "./bound-sessions.js";
import type { HarnessAdapter, HarnessHostContext } from "./harness/types.js";
import type { AdapterResolver } from "./harness/resolve.js";
import type { CompositeBackendClient, PaneBackendClient } from "./backend/composite.js";
import type { StateStamper, TranscriptSummaryCache } from "./activity.js";
import type { FinishedUnseenStore } from "./finished-unseen.js";
import type { MuxNotifier } from "./notifications.js";
import type { ObservabilityLiveInput } from "./observability.js";
import type { PendingSteerStore } from "./pending-steers.js";
import type { ActiveBackendResolver } from "./rpc-backend.js";
import type { AttachCommands } from "./rpc-attach.js";
import type { StatePoller } from "./rpc-state-poll.js";
import type { PaneSeenNegativeCache } from "./rpc-pane-seen.js";
import type { Reconnector } from "./rpc-reconnect.js";
import type { StatusProbes } from "./rpc-probes.js";

// Derived from the SDK: Paseo's compiler can't resolve @getpaseo/client in an install without node_modules.
export type PaseoApi = PluginHandlerContext["paseo"];

export interface ManagementDeps {
  /**
   * `enabled` gates each adapter's overview presence (defaults to true). `piEnabled` is preserved for
   * backward-compatible clients. `backendMode` selects `"auto"` (herdr-core + Rex + tmux) or one of `"herdr-core"`, `"rex"`, `"tmux"`.
   */
  readSettings(): Promise<{ piEnabled: boolean; backendMode?: BackendMode; defaultLaunchBackend?: LaunchBackend; herdrCoreSocketPath?: string; rexBin?: string; notificationsEnabled?: boolean; enabled?(adapterId: string): boolean }>;
  /**
   * One backend used as-is instead of composing the configured ones (tests). `connect` resolves its version, or
   * throws when it is unreachable. Production leaves it out and supplies the clients below.
   */
  backend?: {
    connect(): Promise<{ version: string }>;
    request: BackendRequestFn;
    capabilities?: (paneId?: string) => BackendCapabilities;
    subscribe?: CompositeBackendClient["subscribe"];
  };
  /** Optional `herdr-core` (`hc`) backend client or lazy factory; when supplied, `auto`/`herdr-core` modes include it. */
  herdrCoreClient?: PaneBackendClient | (() => Promise<PaneBackendClient | null> | PaneBackendClient | null);
  /** Absolute path of the `herdr-core` CLI, or null. Defaults to a PATH lookup when `herdrCoreClient` is configured. */
  findHerdrCore?(): Promise<string | null>;
  /** Safe argv builder for attaching to a `herdr-core` terminal (`herdr-core <args...>`). */
  hcAttachArgs?(terminalId: string): string[];
  /** Optional `rex` backend client or lazy factory; when supplied, `auto`/`rex` modes include it. */
  rexClient?: PaneBackendClient | (() => Promise<PaneBackendClient | null> | PaneBackendClient | null);
  /** Absolute path of the `rex` CLI (including standard install locations), or null. Defaults to a PATH lookup when `rexClient` is configured. */
  findRex?(rexBin?: string): Promise<string | null>;
  /** Safe argv builder for focusing a Rex block (`rex <args...>`). */
  rexFocusArgs?(terminalId: string, sessionId?: string): string[];
  /** Optional tmux backend client or lazy factory; when supplied, `auto`/`tmux` modes include it. */
  tmuxClient?: PaneBackendClient | (() => Promise<PaneBackendClient | null> | PaneBackendClient | null);
  /** Optional invalidation subscription fired when backend settings change so cached composites/health are dropped immediately. */
  subscribeBackendInvalidation?(listener: () => void): () => void;
  /** Optional subscription fired whenever any plugin setting changes (including harness flags, default launch backend, and notifications). */
  subscribeSettingsChange?(listener: () => void): () => void;
  /** Optional external overview-dirty notification source (e.g. Paseo agent lifecycle hooks). */
  subscribeOverviewDirty?(listener: () => void): () => void;
  /** Optional subscription fired when Paseo archives an agent (`agent.archive.after`), so in-flight overview snapshots drop stale pre-archive owners without blocking later unarchives. */
  subscribeAgentArchived?(listener: (agentId: string) => void): () => void;
  /** Absolute path of the `tmux` CLI, or null. Defaults to a PATH lookup when `tmuxClient` is configured. */
  findTmux?(): Promise<string | null>;
  /** Safe argv builder for attaching to a tmux pane (`tmux <args...>`). */
  tmuxAttachArgs?(terminalId: string, pane?: { workspaceId?: string; tabId?: string }): string[];
  harnesses: readonly HarnessAdapter[];
  /** Adapter routing for new work (overview rows without a chat, restart); defaults to a resolver over `harnesses`. */
  resolver?: AdapterResolver;
  /** Tests: replaces the stat/realpath check; resolves the canonical directory or throws a user-facing Error. */
  checkDirectory?(path: string): Promise<string>;
  /** Tests: the daemon user's home directory for `~` expansion; defaults to `os.homedir()`. */
  homedir?(): string;
  /** Tests: replaces the in-place restart. */
  restart?: typeof restartAgent;
  /** Bound chats awaiting `mux.chat.ready`. */
  boundSessions?: BoundSessions;
  /** Open conversations by Paseo agent id. */
  openSessions?: OpenSessions;
  /** Shared finished-unseen state store; defaults to a fresh in-memory store. */
  finishedUnseen?: FinishedUnseenStore;
  /** Optional Paseo native notifications sender (`server.notifications`); absent on older hosts or tests. */
  notifications?: PluginNotifications;
  /** Shared live pending-steer state store; defaults to a fresh in-memory store. */
  pendingSteers?: PendingSteerStore;
  /** Environment the CLI would resolve its socket with; defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /**
   * Optional legacy override for the primary companion status check (used by tests). When absent, status is
   * collected directly from registered adapters implementing `HarnessAdapter.companionStatus`.
   */
  companionStatus?(): Promise<CompanionStatus>;
  /** Optional override for the Paseo ToS safety check (`daemon.usage.enabled`); defaults to reading `$PASEO_HOME/config.json`. */
  paseoUsageGuard?(): Promise<PaseoUsageGuard>;
  /** Optional override for explicitly disabling Paseo daemon usage polling (`mux.usage-guard.disable`). */
  disablePaseoUsageGuard?(): Promise<UsageGuardDisableResult>;
  /** Optional override for probing installed backend & agent CLI versions in `mux.diagnostics`. */
  cliVersions?(): Promise<CliVersions>;
  /** Optional override for resolving the longest-running descendant subprocess of a local agent PID. */
  readBlockingSubprocess?(rootPid: number): Promise<BlockingSubprocess | null>;
  /** Optional override for reading a local OS process instance ID (`pid@start`). */
  readProcessInstanceId?: (pid: number, options?: ProcessIdentityReadOptions) => Promise<string>;
  /** Optional reader for tmux hook-vs-screen shadow comparison counters surfaced in `mux.diagnostics`. */
  readHookStatusComparison?(): HookStatusComparison | null;
  /** Optional reader for opt-in hook-first status path & fallback-reason counters surfaced in `mux.diagnostics`. */
  readHookStatusResolution?(): HookStatusResolution | null;
  /** Optional logger for daemon plugin logs (`paseo plugin logs paseo-mux`). Omitted in unit tests unless injected. */
  log?: (message: string) => void;
  /** Minimum interval (ms) between periodic `hookStatusComparison` summary logs emitted by `StatePoller`. Defaults to 5 minutes. */
  hookStatusComparisonLogIntervalMs?: number;
  /** Optional reader for synchronous hook approval decision counters surfaced in `mux.diagnostics`. */
  readHookDecisionStats?(): HookDecisionStats | null;
  /** Optional reader for privacy-safe observability counters surfaced in `mux.diagnostics`. */
  readObservabilityDiagnostics?(live?: ObservabilityLiveInput): ObservabilityDiagnostics | null | undefined;
  /**
   * How often a server-side loop samples the backend to stamp status changes (ms). Absent = no loop, so no agent has a
   * state-change time. The loop starts lazily on overview calls, stops after `statePollLeaseMs` without overview traffic,
   * and never starts the backend.
   */
  statePollMs?: number;
  /**
   * How long (ms) the state-change polling loop stays active after the last `mux.overview` request before stopping.
   * Defaults to `DEFAULT_STATE_POLL_LEASE_MS` (60s).
   */
  statePollLeaseMs?: number;
  /**
   * How often (ms) a low-frequency background loop samples backends for notifications when no foreground overview
   * lease is active, `statePollMs` is configured, and `notifications` is available and enabled. Defaults to
   * `DEFAULT_BACKGROUND_STATE_POLL_MS` (30s); set `0` to disable background sampling.
   */
  backgroundStatePollMs?: number;
  /** TTL (ms) for caching `CompositeBackendClient.checkHealth()` results. Defaults to `DEFAULT_HEALTH_CACHE_TTL_MS` (10s). */
  healthCacheTtlMs?: number;
  /**
   * Directories a harness's session files may be read from (the overview reads a session file's times and model).
   * Defaults to calling `adapter.sessionRoots({ home, env })` for each registered adapter.
   */
  sessionRoots?(adapterId: string): string[];
  /** Tests: a transcript summary cache to inspect; defaults to a fresh one. */
  transcripts?: TranscriptSummaryCache;
  /** Tests: the clock, in ms. */
  now?: () => number;
  /** Per-agent cooldown between automatic/RPC reconnect attempts, in ms. Defaults to 20s. */
  reconnectCooldownMs?: number;
  /** Minimum cooldown between manual quota refreshes per adapter, in ms. Overrides adapter default (60s). */
  quotaRefreshCooldownMs?: number;
  /** Tests: a reconnect cooldown map to inspect; defaults to a fresh one. */
  reconnectLastAttempt?: Map<string, number>;
  /** Coalesce window (ms) for `mux.overview.subscribe` pushes. Defaults to `DEFAULT_OVERVIEW_PUSH_COALESCE_MS` (250ms). */
  overviewPushCoalesceMs?: number;
  /** Periodic reconciliation interval (ms) for `mux.overview.subscribe` (only pushes when semantic state changed). Defaults to `DEFAULT_OVERVIEW_SAFETY_SNAPSHOT_MS` (30s). */
  overviewSafetySnapshotMs?: number;
  /** Consecutive overview build failures before closing active `mux.overview.subscribe` streams with an error. Defaults to `DEFAULT_MAX_OVERVIEW_BUILD_FAILURES` (4). */
  maxOverviewBuildFailures?: number;
  /** Maximum concurrent `mux.overview.subscribe` subscriptions globally. Defaults to `MAX_OVERVIEW_SUBSCRIPTIONS` (32). */
  maxOverviewSubscriptions?: number;
  /** Maximum concurrent `mux.overview.subscribe` subscriptions per client. Defaults to `MAX_OVERVIEW_SUBSCRIPTIONS_PER_CLIENT` (4). */
  maxOverviewSubscriptionsPerClient?: number;
  /** Maximum concurrent `mux.pane.viewing` subscriptions globally. Defaults to `MAX_VIEWER_SUBSCRIPTIONS` (128). */
  maxViewerSubscriptions?: number;
  /** Maximum concurrent `mux.pane.viewing` subscriptions per client. Defaults to `MAX_VIEWER_SUBSCRIPTIONS_PER_CLIENT` (32). */
  maxViewerSubscriptionsPerClient?: number;
}

/** Per-registration state and collaborators shared by the management RPC handlers. */
export interface ManagementContext {
  deps: ManagementDeps;
  resolver: AdapterResolver;
  now: () => number;
  home: () => string;
  /** Validates a folder path (`deps.checkDirectory` or the real stat/realpath check). */
  check: (path: string) => Promise<string>;
  hostContext: () => HarnessHostContext;
  enabledMap: (enabled: (adapterId: string) => boolean) => Record<string, boolean>;
  stamper: StateStamper;
  finishedUnseen: FinishedUnseenStore;
  notifier: MuxNotifier;
  pendingSteers: PendingSteerStore;
  /** Chat agent id -> its bound terminal, refreshed by each overview with a chat list and by `mux.pane.seen` lookups. */
  agentIdToTerminalId: Map<string, string>;
  /** Terminal -> the agent id of the chat the last overview reconciled as its owner. */
  terminalIdToAgentId: Map<string, string>;
  /** Terminal -> the Paseo chat title of the chat the last overview reconciled as its owner (when non-empty). */
  terminalIdToChatTitle: Map<string, string>;
  backend: ActiveBackendResolver;
  attach: AttachCommands;
  statePoll: StatePoller;
  paneSeenCache: PaneSeenNegativeCache;
  reconnects: Reconnector;
  probes: StatusProbes;
  /** Tracks last observed `requiresAttention` state per Paseo agent id so clearing attention clears unseen dots. */
  lastRequiresAttention: Map<string, boolean>;
  /** Marks the overview subscription hub dirty so subscribed clients receive a coalesced snapshot push. */
  notifyOverviewDirty: () => void;
  /** Monotonic sequence counter bumped whenever `agent.archive.after` fires. */
  archiveSeq: () => number;
  /** True when `agentId` was observed archived after `sinceSeq` (strictly per-snapshot; never blocks later unarchives). */
  wasArchivedSince: (agentId: string, sinceSeq: number) => boolean;
}
