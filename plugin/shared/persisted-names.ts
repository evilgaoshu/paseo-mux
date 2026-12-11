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
export const TMUX_HOOK_MARKER = "paseo-mux tmux session hook";
/**
 * Present in session hooks that record `ancestors` (the writing hook's parent pid chain), which lets the plugin
 * ignore a record left by an agent process that has since exited. Hooks without it are reported as outdated.
 */
export const HOOK_PID_ANCESTRY_MARKER = "paseo-mux hook records pid ancestry";
export const CLAUDE_STATUSLINE_MARKER = "paseo-mux claude statusline hook";
export const HOOK_SCRIPT_NAME = "paseo-mux-tmux-session.sh";
export const CLAUDE_STATUSLINE_SCRIPT_NAME = "paseo-mux-claude-statusline.sh";
export const PI_HOOK_EXT_NAME = "paseo-mux-tmux-session.ts";
export const PI_COMPANION_NAME = "paseo-mux-pi-input.ts";
export const PI_COMPANION_MARKER = "// paseo-mux Pi input companion.";
/** Key of our entry in a hooks JSON object written by older installers. */
export const LEGACY_HOOKS_ENTRY = "paseo-mux-tmux";
