import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import * as names from "../shared/persisted-names.js";
import { muxChatClosePanelRpc, muxChatResyncRpc, muxHooksRpc, muxUsageGuardDisableRpc } from "../shared/rpc.js";
import { muxChatCurrentOpenRpc, muxChatCurrentRpc } from "../shared/current-chat.js";
import { muxSettings } from "../shared/settings.js";
import * as cleanupCore from "../server/uninstall-cleanup-core.mjs";
import * as hookSocketPath from "../server/hook-socket-path.mjs";
import * as tmuxHooks from "../scripts/install-tmux-hooks.mjs";
import * as piCompanion from "../scripts/install-pi-companion.mjs";

const read = (rel: string) => readFile(new URL(rel, import.meta.url), "utf8");

describe("persisted on-disk names", () => {
  it("installer scripts export the same names the plugin reads and uninstalls", () => {
    expect(tmuxHooks.TMUX_HOOK_MARKER).toBe(names.TMUX_HOOK_MARKER);
    expect(tmuxHooks.HOOK_PID_ANCESTRY_MARKER).toBe(names.HOOK_PID_ANCESTRY_MARKER);
    expect(tmuxHooks.HOOK_EVENTS_MARKER).toBe(names.HOOK_EVENTS_MARKER);
    expect(tmuxHooks.HOOK_SCRIPT_NAME).toBe(names.HOOK_SCRIPT_NAME);
    expect(tmuxHooks.CLAUDE_STATUSLINE_MARKER).toBe(names.CLAUDE_STATUSLINE_MARKER);
    expect(tmuxHooks.CLAUDE_STATUSLINE_SCRIPT_NAME).toBe(names.CLAUDE_STATUSLINE_SCRIPT_NAME);
    expect(tmuxHooks.PI_HOOK_EXT_NAME).toBe(names.PI_HOOK_EXT_NAME);
    expect(tmuxHooks.TMUX_EVENTS_SUBDIR).toBe(names.TMUX_EVENTS_SUBDIR);
    expect(tmuxHooks.HC_EVENTS_SUBDIR).toBe(names.HC_EVENTS_SUBDIR);
    expect(tmuxHooks.REX_EVENTS_SUBDIR).toBe(names.REX_EVENTS_SUBDIR);
    expect(tmuxHooks.CLAUDE_HOOK_EVENT_KEYS).toEqual(names.CLAUDE_HOOK_EVENT_KEYS);
    expect(piCompanion.COMPANION_NAME).toBe(names.PI_COMPANION_NAME);
    expect(cleanupCore.STATE_DIR_NAME).toBe(names.STATE_DIR_NAME);
    expect(cleanupCore.FINISHED_UNSEEN_STATE_FILE).toBe(names.FINISHED_UNSEEN_STATE_FILE);
    expect(cleanupCore.KNOWN_STATE_FILES).toContain(names.FINISHED_UNSEEN_STATE_FILE);
    expect(cleanupCore.HOOK_SCRIPT_NAME).toBe(names.HOOK_SCRIPT_NAME);
    expect(cleanupCore.CLAUDE_STATUSLINE_SCRIPT_NAME).toBe(names.CLAUDE_STATUSLINE_SCRIPT_NAME);
    expect(cleanupCore.TMUX_EVENTS_SUBDIR).toBe(names.TMUX_EVENTS_SUBDIR);
    expect(cleanupCore.HC_EVENTS_SUBDIR).toBe(names.HC_EVENTS_SUBDIR);
    expect(cleanupCore.REX_EVENTS_SUBDIR).toBe(names.REX_EVENTS_SUBDIR);
    expect(cleanupCore.CLAUDE_HOOK_EVENT_KEYS).toEqual(names.CLAUDE_HOOK_EVENT_KEYS);
    expect(cleanupCore.LEGACY_HOOKS_ENTRY).toBe(names.LEGACY_HOOKS_ENTRY);
    expect(tmuxHooks.HOOK_APPROVAL_DECISION_MARKER).toBe(names.HOOK_APPROVAL_DECISION_MARKER);
    expect(tmuxHooks.HOOK_DECISION_SOCKET_SUBDIR).toBe(names.HOOK_DECISION_SOCKET_SUBDIR);
    expect(tmuxHooks.HOOK_DECISION_SOCKET_NAME).toBe(names.HOOK_DECISION_SOCKET_NAME);
    expect(cleanupCore.HOOK_DECISION_SOCKET_SUBDIR).toBe(names.HOOK_DECISION_SOCKET_SUBDIR);
    expect(cleanupCore.HOOK_DECISION_SOCKET_NAME).toBe(names.HOOK_DECISION_SOCKET_NAME);
    expect(hookSocketPath.STATE_DIR_NAME).toBe(names.STATE_DIR_NAME);
    expect(hookSocketPath.HOOK_DECISION_SOCKET_SUBDIR).toBe(names.HOOK_DECISION_SOCKET_SUBDIR);
    expect(hookSocketPath.HOOK_DECISION_SOCKET_NAME).toBe(names.HOOK_DECISION_SOCKET_NAME);
  });

  it("scripts and the Pi companion spell the state dir, hooks key and companion marker the same way", async () => {
    const shellScript = await read("../server/hooks-shell-script.mjs");
    const hooksConfig = await read("../server/hooks-config.mjs");
    expect(shellScript).toContain(`"${names.STATE_DIR_NAME}", "tmux-sessions"`);
    expect(hooksConfig).toContain(`cfg["${names.LEGACY_HOOKS_ENTRY}"]`);
    for (const script of ["../scripts/install-pi-companion.mjs", "../scripts/uninstall-hooks.mjs"]) {
      expect(await read(script)).toContain(JSON.stringify(names.PI_COMPANION_MARKER));
    }
    expect((await read("../harness-extension/pi.ts")).startsWith(names.PI_COMPANION_MARKER)).toBe(true);
  });

  it("usage-guard disable RPC, session hooks RPC, and config backup prefix match persisted-names constants", () => {
    expect(muxUsageGuardDisableRpc.name).toBe(names.USAGE_GUARD_DISABLE_RPC_NAME);
    expect(names.USAGE_GUARD_DISABLE_RPC_NAME).toBe("mux.usage-guard.disable");
    expect(muxHooksRpc.name).toBe(names.SESSION_HOOKS_RPC_NAME);
    expect(names.SESSION_HOOKS_RPC_NAME).toBe("mux.hooks");
    expect(muxChatResyncRpc.name).toBe(names.CHAT_RESYNC_RPC_NAME);
    expect(names.CHAT_RESYNC_RPC_NAME).toBe("mux.chat.resync");
    expect(muxChatClosePanelRpc.name).toBe(names.CHAT_CLOSE_PANEL_RPC_NAME);
    expect(names.CHAT_CLOSE_PANEL_RPC_NAME).toBe("mux.chat.close-panel");
    expect(muxChatCurrentRpc.name).toBe(names.CHAT_CURRENT_RPC_NAME);
    expect(names.CHAT_CURRENT_RPC_NAME).toBe("mux.chat.current");
    expect(muxChatCurrentOpenRpc.name).toBe(names.CHAT_CURRENT_OPEN_RPC_NAME);
    expect(names.CHAT_CURRENT_OPEN_RPC_NAME).toBe("mux.chat.current.open");
    expect(names.PASEO_CONFIG_BACKUP_PREFIX).toBe("config.json.paseo-mux-backup-");
  });

  it("keeps the terminal id prefix that imported ended chats were saved with", () => {
    expect(names.ENDED_TERMINAL_ID_PREFIX).toBe("ended:");
  });

  it("settings id matches the persisted-names constant", () => {
    expect(names.MUX_SETTINGS_ID).toBe("mux-connection");
    expect(muxSettings.id).toBe(names.MUX_SETTINGS_ID);
  });

  it("loads settings saved with a retired key, drops that key, and keeps the user's other values (#409)", () => {
    expect(names.RETIRED_SETTING_KEYS).toEqual(["preferHookStatus"]);
    for (const stored of [true, false, "garbage"]) {
      const parsed = muxSettings.schema.parse({ preferHookStatus: stored, compactTimeline: false, rexBin: "/opt/rex" });
      expect(parsed).toMatchObject({ compactTimeline: false, rexBin: "/opt/rex" });
      for (const key of names.RETIRED_SETTING_KEYS) expect(parsed).not.toHaveProperty(key);
    }
    for (const key of names.RETIRED_SETTING_KEYS) expect(muxSettings.schema.parse({})).not.toHaveProperty(key);
  });
});
