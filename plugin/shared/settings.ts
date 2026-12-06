import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Host-scoped plugin settings, shared by the server (registerSettings) and the client (useSettings).
 * Keep the existing settings ID and schema version so old host values still load.
 */
export const HARNESS_SETTING_KEYS = ["enablePi", "enableClaude", "enableCodex", "enableAgy"] as const;
export type HarnessSettingKey = (typeof HARNESS_SETTING_KEYS)[number];

export const BACKEND_MODES = ["auto", "herdr-core", "tmux", "rex"] as const;
export type BackendMode = (typeof BACKEND_MODES)[number];
const INPUT_BACKEND_MODES = ["auto", "herdr", "herdr-core", "tmux", "rex"] as const;

export const herdrSettings = defineSettings({
  id: "herdr-connection",
  scope: "host",
  version: 1,
  schema: z.object({
    /** Which terminal backend(s) to use: `auto` runs herdr-core + tmux + Rex simultaneously; single values restrict to one. */
    backendMode: z.enum(INPUT_BACKEND_MODES).default("auto"),
    /** Deprecated legacy Herdr fields kept optional in schema so existing host configs remain valid. */
    herdrSocketPath: z.string().default(""),
    herdrSession: z.string().default(""),
    /** Optional explicit Unix socket path for `herdr-core` (`hc`); empty uses `HC_SOCKET` / `${XDG_RUNTIME_DIR}/herdr-core/default.sock`. */
    herdrCoreSocketPath: z.string().default(""),
    /** Optional explicit path to the `rex` binary; empty uses `PATH`. */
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
    /**
     * Global gate for shell input (default off). Off: every binding is treated as flag-off, persisted ones included, and an
     * open shell conversation freezes. The plugin's own RPCs and bind option never write it; Paseo's generic settings API can,
     * so it guards against accidental opt-in, not against a hostile Paseo client. A setting that cannot be read right now is
     * not "off": input is refused and no opt-in is forgotten.
     */
    allowShell: z.boolean().default(false),
    /**
     * Enable epoch (ms timestamp), stored by the settings UI in the same save as every move of the `allowShell` switch, on or
     * off, so each move stores an epoch no binding holds. A binding records the epoch it opted in under and counts only while
     * the setting still holds it: a chat that opted in before the setting was turned off stays disarmed when it is turned on
     * again, also by a write that only flips `allowShell` back to true (that keeps the off-save's fresh epoch). 0 (never set,
     * or an `allowShell` written without the UI switch) keeps the gate closed.
     */
    allowShellEpoch: z.number().int().nonnegative().default(0),
  }).transform(({ enablePi, enableOmp, backendMode, ...values }) => ({
    ...values,
    backendMode: (backendMode === "herdr" ? "auto" : backendMode) as BackendMode,
    enablePi: enablePi ?? (enableOmp !== false),
  })),
});

/** Whether an adapter gated by `settingKey` is enabled in the given settings object (absent key = always enabled). */
export function isHarnessEnabled(
  values: Partial<Record<HarnessSettingKey, boolean>>,
  settingKey: HarnessSettingKey | undefined,
): boolean {
  return settingKey ? values[settingKey] !== false : true;
}

/** The enable epoch while the shell gate is open (setting on with a nonzero epoch), else null. On with epoch 0 is closed: the UI switch did not write it. */
export function shellGateEpoch(values: { allowShell: boolean; allowShellEpoch: number }): number | null {
  return values.allowShell && values.allowShellEpoch > 0 ? values.allowShellEpoch : null;
}

/** The shell gate as last read: an open epoch, `null` (read, and closed), or `"unknown"` (not read yet, or the read failed). */
export type ShellGate = number | null | "unknown";

/**
 * Notices the Herdr screen can stop showing as a dialog. Host-scoped like the view setting, so every device on this host
 * shares the choice. `hideShellNotice`: the "new terminal opened, shell input is off" dialog was dismissed with "Don't show
 * this again"; the screen then shows the same text as a longer toast.
 */
export const herdrNoticeSettings = defineSettings({
  id: "herdr-overview-notices",
  scope: "host",
  version: 1,
  schema: z.object({
    hideShellNotice: z.boolean().default(false),
  }),
});

/**
 * How the Herdr screen orders its agents. Host-scoped (the SDK has no per-device store), so every device that opens this
 * host shares one choice. `field` is validated by the client against its sort list, so an unknown value falls back to Herdr order.
 */
export const herdrViewSettings = defineSettings({
  id: "herdr-overview-view",
  scope: "host",
  version: 1,
  schema: z.object({
    field: z.string().max(32).default("herdr"),
    dir: z.enum(["asc", "desc"]).nullable().default(null),
    grouped: z.boolean().default(true),
    /** Off by default so plain shell panes do not clutter AI agent rows. */
    showShells: z.boolean().default(false),
  }),
});

/**
 * Whether Herdr overview rows show the compact summary (default: status badge, names, one time fact and the main button)
 * or expanded details (all facts, raw ids, attach command, restart and duplicate archiving). Host-scoped like
 * `herdr-overview-view`, so every device that opens this host shares one choice.
 */
export const herdrDensitySettings = defineSettings({
  id: "herdr-overview-density",
  scope: "host",
  version: 1,
  schema: z.object({
    expanded: z.boolean().default(false),
  }),
});
