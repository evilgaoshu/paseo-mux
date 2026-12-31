/**
 * Names this plugin writes to users' machines: hook scripts registered in each agent's settings
 * (`~/.claude/settings.json`, `~/.codex/hooks.json`, …), the session-id state those hooks keep writing,
 * the Pi input companion and the markers uninstall uses to recognise only our own files. Changing one
 * strands what is already installed (hooks write where the plugin no longer reads, uninstall skips them),
 * so a change needs a migration that reads and cleans both names.
 *
 * `scripts/*.mjs` and `harness-extension/pi.ts` run outside the plugin and keep their own copies;
 * `test/persisted-names.test.ts` keeps them in step.
 */

/** Directory under `$XDG_STATE_HOME` (default `~/.local/state`) holding hook state, quota caches and attachments. */
export const STATE_DIR_NAME = "paseo-mux";
/** Persisted store of background panes that finished a turn while unseen, under `STATE_DIR_NAME`. */
export const FINISHED_UNSEEN_STATE_FILE = "finished-unseen.json";
/** Files `<prefix><sha256>.json` under `STATE_DIR_NAME`: turns that ended with no native end record. */
export const SETTLED_HEAD_FILE_PREFIX = "settled-head-";
export const TMUX_HOOK_MARKER = "paseo-mux tmux session hook";
/**
 * Present in session hooks that record `ancestors` (the writing hook's parent pid chain), which lets the plugin
 * ignore a record left by an agent process that has since exited. Hooks without it are reported as outdated.
 */
export const HOOK_PID_ANCESTRY_MARKER = "paseo-mux hook records pid ancestry";
/**
 * Present in Claude Code hooks that also record async lifecycle events (`UserPromptSubmit`, `PermissionRequest`,
 * `PostToolUse`, `PostToolUseFailure`, `Stop`, `StopFailure`, `Interrupt`). Older Claude hooks without it are
 * reported as outdated so re-running the installer upgrades them.
 */
export const HOOK_EVENTS_MARKER = "paseo-mux hook records lifecycle events";
/**
 * Present in hooks that support synchronous permission decisions over the local Unix decision socket.
 * Hooks without it continue working for session discovery and display-only card enrichment.
 */
export const HOOK_APPROVAL_DECISION_MARKER = "paseo-mux hook supports permission decisions";
export const CLAUDE_STATUSLINE_MARKER = "paseo-mux claude statusline hook";
export const HOOK_SCRIPT_NAME = "paseo-mux-tmux-session.sh";
export const CLAUDE_STATUSLINE_SCRIPT_NAME = "paseo-mux-claude-statusline.sh";
export const PI_HOOK_EXT_NAME = "paseo-mux-tmux-session.ts";
export const PI_COMPANION_NAME = "paseo-mux-pi-input.ts";
export const PI_COMPANION_MARKER = "// paseo-mux Pi input companion.";
/** Subdirectories under `<stateRoot>/<STATE_DIR_NAME>/` storing per-event async hook records. */
export const TMUX_EVENTS_SUBDIR = "tmux-events";
export const HC_EVENTS_SUBDIR = "hc-events";
export const REX_EVENTS_SUBDIR = "rex-events";
/** Dedicated `0700` subdirectory and `0600` Unix socket filename for synchronous hook approval decisions. */
export const HOOK_DECISION_SOCKET_SUBDIR = "hook";
export const HOOK_DECISION_SOCKET_NAME = "s";
/** All Claude Code hook event keys managed by `install-tmux-hooks.mjs` and removed on uninstall. */
export const CLAUDE_HOOK_EVENT_KEYS = Object.freeze([
  "SessionStart",
  "UserPromptSubmit",
  "PermissionRequest",
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
  "StopFailure",
  "Interrupt",
] as const);
/** Key of our entry in a hooks JSON object written by older installers. */
export const LEGACY_HOOKS_ENTRY = "paseo-mux-tmux";
/** RPC name for explicitly disabling Paseo daemon usage polling in `$PASEO_HOME/config.json`. */
export const USAGE_GUARD_DISABLE_RPC_NAME = "mux.usage-guard.disable";
/** RPC name for inspecting, installing, and removing optional session hooks (`mux.hooks`). */
export const SESSION_HOOKS_RPC_NAME = "mux.hooks";
/** RPC name for resynchronizing a connected chat's live turn and error status (`mux.chat.resync`). */
export const CHAT_RESYNC_RPC_NAME = "mux.chat.resync";
/** RPC name for closing an interactive terminal panel/overlay via one guarded Esc (`mux.chat.close-panel`). */
export const CHAT_CLOSE_PANEL_RPC_NAME = "mux.chat.close-panel";
/** RPC name for asking whether a read-only chat's pane now runs an agent to continue with (`mux.chat.current`). */
export const CHAT_CURRENT_RPC_NAME = "mux.chat.current";
/** RPC name for opening the chat of the agent that runs in a read-only chat's pane now (`mux.chat.current.open`). */
export const CHAT_CURRENT_OPEN_RPC_NAME = "mux.chat.current.open";
/** Filename prefix for backups created before updating Paseo's `config.json`. */
export const PASEO_CONFIG_BACKUP_PREFIX = "config.json.paseo-mux-backup-";
/** Host-scoped settings id registered with Paseo (`settings.mux-connection.*`). Changing it orphans saved user settings. */
export const MUX_SETTINGS_ID = "mux-connection";
/**
 * Start of the terminal id an imported ended session is saved with (`<prefix><adapter>:<session id>`). It is no backend's
 * id: no pane ever has it. Saved chats keep it until their session is resumed or found in a pane.
 */
export const ENDED_TERMINAL_ID_PREFIX = "ended:";
/** Provider id of the removed screen-sample chats. Kept registered (`server/retired-provider.ts`) so Paseo can still open them, read-only. */
export const RETIRED_PROVIDER_ID = "mux-generic";
/**
 * Setting keys that older versions stored under `MUX_SETTINGS_ID`. The schema drops them on read; never reuse one
 * for something else, because an old value may still be on disk.
 */
export const RETIRED_SETTING_KEYS = ["preferHookStatus"] as const;
