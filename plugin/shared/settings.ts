import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Host-scoped plugin settings, shared by the server (registerSettings) and the client (useSettings).
 * Keep the existing settings ID and schema version so old host values still load.
 */
export const herdrSettings = defineSettings({
  id: "herdr-connection",
  scope: "host",
  version: 1,
  schema: z.object({
    herdrSocketPath: z.string().default(""),
    herdrSession: z.string().default(""),
    /** Off: no new Pi discovery, import or launch. Open chats stay observable and can finish or stop. */
    enablePi: z.boolean().optional(),
    // Read the retired switch only to carry an old opt-out forward.
    enableOmp: z.boolean().optional(),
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
  }).transform(({ enablePi, enableOmp, ...values }) => ({ ...values, enablePi: enablePi ?? (enableOmp !== false) })),
});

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
