import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * P3.7 management RPC contracts, shared by server handlers (`server.handle`) and the client (`useRpc`).
 * The client never sends a socket path: the server resolves the Herdr target from the host settings.
 *
 * There is no `herdr.agent.start`, and the Herdr screen never launches a process: every "New agent" binds a Paseo chat
 * (`agents.create` with the `herdrBind` option) to a terminal pane that already exists, or to one `herdr.pane.create` or
 * `herdr.workspace.create` just opened. A plugin RPC can't create the chat itself, because the plugin SDK has no
 * agent-import call.
 */

export const agentStatusSchema = z.enum(["idle", "working", "blocked", "done", "unknown"]);
export type HerdrAgentStatus = z.infer<typeof agentStatusSchema>;

export const backendKindSchema = z.enum(["herdr", "herdr-core", "tmux", "rex"]);
export type BackendKind = z.infer<typeof backendKindSchema>;

export const backendModeSchema = z.enum(["auto", "herdr-core", "tmux", "rex"]);
export type BackendModeWire = z.infer<typeof backendModeSchema>;

export const backendsHealthSchema = z.object({
  mode: z.enum(["auto", "herdr", "herdr-core", "tmux", "rex"]).transform((m): BackendModeWire => (m === "herdr" ? "auto" : m)),
  herdr: z.object({
    enabled: z.boolean(),
    available: z.boolean(),
    version: z.string().nullable().default(null),
    autoStarted: z.boolean().default(false),
    error: z.string().nullable().default(null),
  }).optional(),
  herdrCore: z.object({
    enabled: z.boolean(),
    available: z.boolean(),
    version: z.string().nullable().default(null),
    terminals: z.number().int().nonnegative().default(0),
    error: z.string().nullable().default(null),
  }).optional(),
  tmux: z.object({
    enabled: z.boolean(),
    available: z.boolean(),
    version: z.string().nullable().default(null),
    sessions: z.number().int().nonnegative().default(0),
    error: z.string().nullable().default(null),
  }),
  rex: z.object({
    enabled: z.boolean(),
    available: z.boolean(),
    version: z.string().nullable().default(null),
    sessions: z.number().int().nonnegative().default(0),
    error: z.string().nullable().default(null),
  }).optional(),
});
export type BackendsHealth = z.infer<typeof backendsHealthSchema>;

/** Where the effective Herdr socket came from, highest priority first. */
export const targetSourceSchema = z.enum(["settingPath", "envPath", "settingSession", "envSession", "default"]);
export type TargetSource = z.infer<typeof targetSourceSchema>;

export const herdrTargetSchema = z.object({
  socketPath: z.string(),
  /** Named Herdr session, or null for the default session. */
  herdrSession: z.string().nullable(),
  source: targetSourceSchema,
  /** True only for an explicitly configured, non-default `herdrSession` setting with no socket override. */
  autoStart: z.boolean(),
  /** Why auto-start is off, for the settings screen; null when `autoStart` is true. */
  autoStartDisabledReason: z.string().nullable(),
});
export type HerdrTarget = z.infer<typeof herdrTargetSchema>;

export const connectionSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("connected"),
    version: z.string(),
    /** True when this plugin process started the Herdr server for this target. */
    autoStarted: z.boolean(),
  }),
  z.object({ status: z.literal("unavailable"), error: z.string() }),
]);
export type HerdrConnection = z.infer<typeof connectionSchema>;

export const overviewAgentSchema = z.object({
  /** Which backend owns this pane (`herdr` or `tmux`); optional for older daemons. */
  backend: backendKindSchema.optional(),
  terminalId: z.string(),
  paneId: z.string(),
  /** Herdr agent name (`paseo-xxxxxx` for agents launched from Paseo), if any. */
  name: z.string().nullable(),
  /** Terminal title as reported by Herdr (often the harness prompt plus the conversation title), if any. */
  title: z.string().nullable(),
  /** Herdr agent kind, e.g. `pi`. */
  kind: z.string().nullable(),
  /** Harness label when a registered harness owns this kind, e.g. `Pi`; else null. */
  harness: z.string().nullable(),
  /** Paseo provider id when a registered harness owns this kind, e.g. `herdr-pi`; else null. */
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
   * Runs the attach without a shell (absolute `herdr` path + args), for a Paseo terminal. Null when the
   * daemon can't find `herdr` on PATH, or when the target is a socket path the Herdr CLI wouldn't reach
   * by session name.
   */
  attach: z.object({ command: z.string(), args: z.array(z.string()) }).nullable(),
  /** Whether the process has its input endpoint (companion); false = read-only until restarted; null = not known. */
  inputReady: z.boolean().nullable(),
  /** An in-place restart (same pane and session) is possible for this harness and agent. */
  canRestart: z.boolean(),
  /**
   * Everything below is defaulted: a daemon that predates it omits it, and the overview still parses (the client then
   * shows no time or pane number for that agent; it never invents one).
   */
  /** Herdr's 1-based pane number within its tab (position in `pane.list` when Herdr sends no number); null when unknown. */
  paneNumber: z.number().int().nullable().default(null),
  /** The pane's own name when the Herdr user gave it one (`herdr pane rename`); null otherwise. */
  paneLabel: z.string().max(200).nullable().default(null),
  /**
   * True for a pane with no detected agent: a plain shell or any other program. Such a row has no agent status (its `status`
   * is `unknown` and the client does not show it), no transcript facts and no restart; it can be opened in a terminal.
   */
  plain: z.boolean().default(false),
  /** Plain panes only: the foreground program's name (`zsh`, `vim`); null when Herdr didn't say, and for an agent. */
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
  /** Which backend owns this workspace (`herdr` or `tmux`); optional for older daemons. */
  backend: backendKindSchema.optional(),
  workspaceId: z.string(),
  number: z.number().int(),
  label: z.string(),
  focused: z.boolean(),
  /** cwd of the workspace's first pane; null when Herdr reports none. */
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

export const herdrTargetRpc = defineRpc({
  name: "herdr.target",
  input: z.object({}),
  output: z.object({
    target: herdrTargetSchema,
    piEnabled: z.boolean(),
    enabledHarnesses: z.record(z.string(), z.boolean()).optional(),
    backendMode: backendModeSchema.optional(),
  }),
});

export const herdrOverviewRpc = defineRpc({
  name: "herdr.overview",
  input: z.object({
    /**
     * Check readiness without ever starting Herdr, whatever the target's auto-start says. The archive re-check
     * sets it, so tapping a button can't spawn a server. A daemon that predates it ignores it and may start Herdr.
     */
    noAutoStart: z.boolean().optional(),
  }),
  output: z.object({
    target: herdrTargetSchema,
    piEnabled: z.boolean(),
    connection: connectionSchema,
    /**
     * Pi input companion install state; the client warns on anything but `current` while Pi is enabled.
     * The server always sends it. The client parses every overview against this schema, so a field the running daemon
     * lacks fails the whole call unless it is optional or defaulted. Only `companion`, `serverNow`, `statePollMs`, each
     * agent's `duplicateChatIds` and each agent's time, pane, model and cache fields are tolerant here (a daemon without
     * them still shows the overview, without a banner, duplicate cleanup or times), and `herdr.autoStarted` in the
     * diagnostics; any other newer required field still breaks a client against an older daemon.
     */
    companion: companionStatusSchema.optional(),
    /** Per-adapter companion install states, keyed by adapter id (for adapters that use a companion). */
    companions: z.record(z.string(), companionStatusSchema).optional(),
    /** Per-adapter enable flags keyed by adapter id. */
    enabledHarnesses: z.record(z.string(), z.boolean()).optional(),
    /** Paseo ToS safety check for `daemon.usage.enabled` in `$PASEO_HOME/config.json`. */
    paseoUsageGuard: paseoUsageGuardSchema.optional(),
    /** Per-backend health (Herdr + tmux) under the configured `backendMode`. */
    backends: backendsHealthSchema.optional(),
    /** ISO, the daemon's clock when it built this answer; the client corrects its own clock skew with it. */
    serverNow: z.string().optional(),
    /** How often the plugin samples Herdr for state changes; state times are only accurate to about this. */
    statePollMs: z.number().int().optional(),
    /** Shell input is allowed in the plugin settings now; a new agent in a plain shell pane can only chat then. */
    shellInput: z.boolean().default(false),
    /** Empty when the connection is unavailable. */
    workspaces: z.array(overviewWorkspaceSchema),
    /** Linking Herdr agents to Paseo chats failed; agents still show, but "Open chat" may be missing. */
    chatError: z.string().nullable(),
  }),
});

/**
 * Everything a bug report needs from the daemon side, and nothing else: no prompts, titles, folders,
 * transcript text, environment values or file contents. The server builds it from an allowlist
 * (`server/diagnostics.ts`), and the schema strips any other key.
 */
export const diagnosticsSchema = z.object({
  /** `version` in the plugin's package.json. */
  pluginVersion: z.string(),
  /** The resolved Herdr target, as the settings screen shows it. */
  target: z.object({
    socketPath: z.string(),
    herdrSession: z.string().nullable(),
    source: targetSourceSchema,
    autoStart: z.boolean(),
  }),
  piEnabled: z.boolean(),
  /** Per-adapter enable flags keyed by adapter id. */
  enabledHarnesses: z.record(z.string(), z.boolean()).optional(),
  herdr: z.object({
    connected: z.boolean(),
    /** Herdr's version from its ping; null when it couldn't be reached. */
    version: z.string().nullable(),
    /** True when this plugin started Herdr (this report may be what started it, so `connected` is the state after that start); false when Herdr was already running or couldn't be reached. */
    autoStarted: z.boolean().default(false),
    /** Why Herdr was unreachable or couldn't be listed (cut to 300 characters); null when fine. */
    error: z.string().nullable(),
  }),
  companion: companionStatusSchema,
  /** Per-adapter companion install states, keyed by adapter id. */
  companions: z.record(z.string(), companionStatusSchema).optional(),
  /** Paseo ToS safety check for `daemon.usage.enabled` in `$PASEO_HOME/config.json`. */
  paseoUsageGuard: paseoUsageGuardSchema.optional(),
  /** Per-backend health (Herdr + tmux). */
  backends: backendsHealthSchema.optional(),
  agents: z.array(z.object({ paneId: z.string(), inputReady: z.boolean().nullable() })),
  counts: z.object({
    agents: z.number().int(),
    inputReady: z.number().int(),
    readOnly: z.number().int(),
    /** Agents whose input readiness isn't known (not a Pi agent, or the check failed). */
    unknown: z.number().int(),
  }),
});
export type Diagnostics = z.infer<typeof diagnosticsSchema>;

export const herdrDiagnosticsRpc = defineRpc({
  name: "herdr.diagnostics",
  input: z.object({}),
  output: diagnosticsSchema,
});

/** Restart an idle agent in place (same pane and session) so it loads its input companion (R35). */
export const herdrAgentRestartRpc = defineRpc({
  name: "herdr.agent.restart",
  input: z.object({ terminalId: z.string(), paneId: z.string() }),
  output: z.object({ pid: z.number().int() }),
});

/**
 * The client created a chat bound to an existing agent (`herdrBind`) and Paseo is now listening: send its
 * earlier conversation. Paseo drops rows a provider sends before it subscribes to a created chat.
 */
export const herdrChatReadyRpc = defineRpc({
  name: "herdr.chat.ready",
  input: z.object({ terminalId: z.string() }),
  output: z.object({ flushed: z.number().int() }),
});

/**
 * Reconnect stale non-archived `herdr-*` Paseo chats whose backing terminal/agent is still live,
 * using `paseo.agents.ref(id).reload()` so Paseo reopens `session.open("replay")`, reconciles
 * missed transcript rows, and resumes live tailing with zero user prompt.
 */
export const herdrChatReconnectRpc = defineRpc({
  name: "herdr.chat.reconnect",
  input: z.object({
    agentId: z.string().min(1).optional(),
    /** Explicit user click: bypasses per-agent cooldown while still enforcing archived/live/active/single-flight guards. */
    force: z.boolean().optional(),
  }),
  output: z.object({
    reconnected: z.array(z.string()),
    skipped: z.array(z.string()),
  }),
});

/**
 * Turn shell input on or off for an open conversation (`agentId` = its Paseo agent id). On makes prompt text run as shell
 * commands in a plain shell pane; off is the kill switch (a conversation bound to a shell freezes). The flag is part of
 * the chat's persistence, so it survives a reload; turning it on records the plugin setting's current enable epoch, and the
 * opt-in lasts only while the setting holds that epoch. `applied` is false when the conversation is read-only: the flag is then
 * kept for when it is reopened. Errors when the plugin setting is off, when no open conversation in this plugin has `agentId`
 * (for off: nothing was stopped now; a closed conversation loses the flag when it is next opened), or when it is bound to an agent.
 */
export const herdrChatAllowShellRpc = defineRpc({
  name: "herdr.chat.allow-shell",
  input: z.object({ agentId: z.string().min(1), enabled: z.boolean() }),
  output: z.object({ enabled: z.boolean(), applied: z.boolean() }),
});

/**
 * After a shell prompt whose delivery Paseo could not confirm (typing or Enter failed or timed out), shell input stays blocked
 * for that conversation: text may sit on the command line, or the command may have run. The user checks the terminal and
 * calls this (or reopens the conversation) to continue. `acknowledged` is false when nothing was blocked.
 */
export const herdrChatShellAcknowledgeRpc = defineRpc({
  name: "herdr.chat.shell-acknowledge",
  input: z.object({ agentId: z.string().min(1) }),
  output: z.object({ acknowledged: z.boolean() }),
});

/**
 * Archive the duplicate chats the user was shown for one terminal, after the server re-reads the owner chat
 * (compare-and-archive): nothing is archived unless `ownerId` is still the terminal's owner, and only ids that are
 * still its live duplicates are. Never starts Herdr. Archived chats stay restorable from Paseo's archive.
 * The server's check and its archive calls are separate steps, so a reply that lands between them still wins.
 */
export const herdrDuplicatesArchiveRpc = defineRpc({
  name: "herdr.duplicates.archive",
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

export const herdrWorkspaceCreateRpc = defineRpc({
  name: "herdr.workspace.create",
  input: z.object({
    cwd: z.string().trim().min(1, "Enter a folder path"),
    label: z.string().trim().max(80).optional(),
  }),
  output: z.object({
    workspaceId: z.string(),
    label: z.string(),
    cwd: z.string(),
    /** The new workspace's first pane (a plain shell); absent from a daemon that predates it. */
    paneId: z.string().optional(),
    terminalId: z.string().optional(),
    shellInput: z.boolean().optional(),
    /** `herdr terminal attach <terminal id>` for the first pane, to open it as a Paseo terminal; null when the daemon can't run `herdr` that way. */
    attach: attachSpecSchema.nullable().optional(),
  }),
});

/**
 * "New agent in this workspace": open a new Herdr tab (one empty shell pane) in an existing workspace. It never starts a
 * program in the pane. The client then binds a chat to the pane when `shellInput` is true; the plugin setting that lets a
 * chat type into a plain shell is off by default, and then the pane just appears in the list.
 */
export const herdrPaneCreateRpc = defineRpc({
  name: "herdr.pane.create",
  input: z.object({ workspaceId: z.string().min(1) }),
  output: z.object({
    workspaceId: z.string(),
    tabId: z.string(),
    paneId: z.string(),
    /** Which backend owns this pane (`herdr` or `tmux`); optional for older daemons. */
  backend: backendKindSchema.optional(),
  terminalId: z.string(),
    /** The new pane's folder as Herdr reports it; null when it doesn't. */
    cwd: z.string().nullable(),
    shellInput: z.boolean(),
    /** `herdr terminal attach <terminal id>` for the new pane, so the client can open it as a Paseo terminal; null when unavailable. */
    attach: attachSpecSchema.nullable().optional(),
  }),
});

export const folderSourceSchema = z.enum(["herdr", "paseo", "filesystem"]);
export type FolderSource = z.infer<typeof folderSourceSchema>;
export const folderSuggestionSchema = z.object({ path: z.string(), source: folderSourceSchema });
export type FolderSuggestion = z.infer<typeof folderSuggestionSchema>;

/**
 * Folder autocomplete for the Herdr screen's folder fields. The daemon host owns the filesystem and the
 * home directory, so the client asks here (it also uses `resolved` to turn `~/x` into an absolute path).
 */
export const herdrFoldersSuggestRpc = defineRpc({
  name: "herdr.folders.suggest",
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

/**
 * Manual-only Antigravity quota refresh: executes `agy -p "/usage" --output-format json` strictly on explicit user tap
 * (never called on timers or startup) and caches the result locally for `session.metrics`.
 */
export const herdrQuotaRefreshAgyRpc = defineRpc({
  name: "herdr.quota.refresh-agy",
  input: z.object({}),
  output: z.object({
    fiveHour: quotaWindowSchema.optional(),
    weekly: quotaWindowSchema.optional(),
    updatedAt: z.string().optional(),
  }),
});
