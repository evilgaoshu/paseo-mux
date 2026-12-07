import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Host-scoped plugin settings, shared by the server (registerSettings) and the client (useSettings).
 */
export const HARNESS_SETTING_KEYS = ["enablePi", "enableClaude", "enableCodex", "enableAgy"] as const;
export type HarnessSettingKey = (typeof HARNESS_SETTING_KEYS)[number];

export const BACKEND_MODES = ["auto", "herdr-core", "tmux", "rex"] as const;
export type BackendMode = (typeof BACKEND_MODES)[number];

export const muxSettings = defineSettings({
  id: "mux-connection",
  scope: "host",
  version: 1,
  schema: z.object({
    /** Which terminal backend(s) to use: `auto` runs herdr-core + tmux + Rex simultaneously; single values restrict to one. */
    backendMode: z.enum(BACKEND_MODES).default("auto"),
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
  }).transform(({ enablePi, enableOmp, ...values }) => ({
    ...values,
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

/**
 * How the Mux screen orders its agents. Host-scoped (the SDK has no per-device store), so every device that opens this
 * host shares one choice. `field` is validated by the client against its sort list, so an unknown value falls back to the backend order.
 */
export const muxViewSettings = defineSettings({
  id: "mux-overview-view",
  scope: "host",
  version: 1,
  schema: z.object({
    field: z.string().max(32).default("order"),
    dir: z.enum(["asc", "desc"]).nullable().default(null),
    grouped: z.boolean().default(true),
    /** Off by default so plain shell panes do not clutter AI agent rows. */
    showShells: z.boolean().default(false),
  }),
});

/**
 * Whether the backend overview rows show the compact summary (default: status badge, names, one time fact and the main button)
 * or expanded details (all facts, raw ids, attach command, restart and duplicate archiving). Host-scoped like
 * `mux-overview-view`, so every device that opens this host shares one choice.
 */
export const muxDensitySettings = defineSettings({
  id: "mux-overview-density",
  scope: "host",
  version: 1,
  schema: z.object({
    expanded: z.boolean().default(false),
  }),
});
