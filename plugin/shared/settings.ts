import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { MUX_SETTINGS_ID } from "./persisted-names.js";
import { normalizeRemoteHostAliases, type RemoteHostAliases } from "./remote.js";

export type { RemoteHostAliases };

/**
 * Host-scoped plugin settings, shared by the server (registerSettings) and the client (useSettings).
 */
export const HARNESS_SETTING_KEYS = ["enablePi", "enableClaude", "enableCodex", "enableAgy"] as const;
export type HarnessSettingKey = (typeof HARNESS_SETTING_KEYS)[number];

export const BACKEND_MODES = ["auto", "herdr-core", "tmux", "rex"] as const;
export type BackendMode = (typeof BACKEND_MODES)[number];

export const LAUNCH_BACKENDS = ["auto", "herdr-core", "rex", "tmux"] as const;
export type LaunchBackend = (typeof LAUNCH_BACKENDS)[number];

export const DEFAULT_HOOK_APPROVAL_WAIT_SECONDS = 30;
export const MIN_HOOK_APPROVAL_WAIT_SECONDS = 5;
export const MAX_HOOK_APPROVAL_WAIT_SECONDS = 120;

const HOOK_APPROVAL_WAIT_SCHEMA_ERROR = "Must be 0 (disabled) or between 5 and 120 seconds";

export function isValidHookApprovalWaitSeconds(value: number): boolean {
  return (
    Number.isInteger(value) &&
    (value === 0 || (value >= MIN_HOOK_APPROVAL_WAIT_SECONDS && value <= MAX_HOOK_APPROVAL_WAIT_SECONDS))
  );
}

export const muxSettings = defineSettings({
  id: MUX_SETTINGS_ID,
  scope: "host",
  version: 1,
  schema: z.object({
    /** Which terminal backend(s) to use: `auto` runs herdr-core + tmux + Rex simultaneously; single values restrict to one. */
    backendMode: z.enum(BACKEND_MODES).default("auto"),
    /** Default target backend for new panes/workspaces when `backendMode === "auto"`. Ignored under single-backend modes. */
    defaultLaunchBackend: z.enum(LAUNCH_BACKENDS).default("auto"),
    /** Optional explicit Unix socket path for `herdr-core` (`hc`); empty uses `HC_SOCKET`, `${XDG_RUNTIME_DIR}/herdr-core/<session>.sock`, or `${XDG_STATE_HOME:-~/.local/state}/herdr-core/<session>/<session>.sock`. */
    herdrCoreSocketPath: z.string().default(""),
    /** Optional explicit path to the `rex` binary; empty checks `PATH` and standard install locations (e.g. `Rex.app`, `~/.local/bin/rex`). */
    rexBin: z.string().default(""),
    /** Off: no new Pi discovery, import or launch. Open chats stay observable and can finish or stop. */
    enablePi: z.boolean().optional(),
    // Read the retired switch only to carry an old opt-out forward.
    enableOmp: z.boolean().optional(),
    /** Off: no new Claude Code discovery, import or launch. Open chats stay observable and can finish or stop. */
    enableClaude: z.boolean().default(true),
    /** Off: no new Codex discovery, import or launch. Open chats stay observable and can finish or stop. */
    enableCodex: z.boolean().default(true),
    /** Off: no new Antigravity (agy) discovery, import or launch. Open chats stay observable and can finish or stop. */
    enableAgy: z.boolean().default(true),
    /** On: collapse consecutive thinking, shell, and read steps into one expandable row. File edits keep native cards. */
    compactTimeline: z.boolean().default(true),
    /** On: send Paseo native notifications when a Mux agent becomes blocked or finishes a turn while unseen. */
    notificationsEnabled: z.boolean().default(true),
    /** Seconds Claude Code's synchronous PermissionRequest hook waits for a Paseo decision before falling back to the terminal dialog (0 disables hook decisions; otherwise 5..120). */
    hookApprovalWaitSeconds: z
      .number()
      .int(HOOK_APPROVAL_WAIT_SCHEMA_ERROR)
      .refine(isValidHookApprovalWaitSeconds, HOOK_APPROVAL_WAIT_SCHEMA_ERROR)
      .default(DEFAULT_HOOK_APPROVAL_WAIT_SECONDS),
    /** Experimental (off by default): prefer validated local lifecycle hook events over terminal screen detection for agent status, falling back to screen detection when missing/expired/invalid. */
    preferHookStatus: z.boolean().default(false),
    /** Explicit remote machine name -> Paseo host `serverId` aliases (case-sensitive keys; never stores mutable labels). */
    remoteHostAliases: z.record(z.string(), z.string()).default({}),
  }).transform(({ enablePi, enableOmp, remoteHostAliases, ...values }) => ({
    ...values,
    enablePi: enablePi ?? (enableOmp !== false),
    remoteHostAliases: normalizeRemoteHostAliases(remoteHostAliases),
  })),
});

/** Whether an adapter gated by `settingKey` is enabled in the given settings object (absent key = always enabled). */
export function isHarnessEnabled(
  values: Partial<Record<HarnessSettingKey, boolean>>,
  settingKey: HarnessSettingKey | undefined,
): boolean {
  return settingKey ? values[settingKey] !== false : true;
}
