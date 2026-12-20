import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { compareVersions, parseVersion } from "../../compat.js";
import {
  claudeContextWindowMax,
  EXTENDED_WINDOW,
  hasNative1mWindow,
  parseClaudeModelVersion,
  STANDARD_WINDOW,
} from "./model-window.js";
import { claudeConfigDir, type ClaudePathContext } from "./paths.js";
import { readClaudeSettingsFile } from "./settings-file.js";

/** Window of `/autocompact auto` on models with a native 1M window. */
const AUTO_COMPACT_WINDOW = 400_000;
/** Claude Code raises smaller auto-compact sizes to this. */
const MIN_AUTO_COMPACT_WINDOW = 100_000;
/** Before this version `auto` compacted native 1M models at the full window. */
const AUTO_COMPACT_400K_SINCE = parseVersion("2.1.334");

/** The parts of Claude Code's `settings.json` that size the auto-compact window. */
export interface ClaudeWindowSettings {
  readonly autoCompactOff?: boolean;
  readonly disable1m?: boolean;
  /** `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` is set, which puts native 1M models back on the full window by default. */
  readonly percentOverride?: boolean;
  readonly envWindow?: number;
  readonly window?: number;
  readonly modelWindows?: ReadonlyMap<string, number>;
}

function settingsWindow(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= MIN_AUTO_COMPACT_WINDOW ? value : undefined;
}

/** `200000`, `200k` or `1M`. A smaller number is raised to the minimum, as Claude Code does; anything else is ignored. */
function envWindow(value: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)([km]?)$/i.exec(value);
  if (!match) return undefined;
  const unit = match[2]!.toLowerCase();
  const tokens = Math.round(Number(match[1]) * (unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1));
  return Number.isSafeInteger(tokens) && tokens > 0 ? Math.max(tokens, MIN_AUTO_COMPACT_WINDOW) : undefined;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Pick the auto-compact settings out of a parsed `settings.json`. */
export function parseClaudeWindowSettings(settings: Record<string, unknown> | null): ClaudeWindowSettings {
  if (!settings) return {};
  const env = asObject(settings.env);
  const envText = (name: string): string => {
    const value = env[name];
    return typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
  };
  const envOn = (name: string): boolean => /^(?:1|true|yes|on)$/i.test(envText(name));

  const modelWindows = new Map<string, number>();
  for (const [model, entry] of Object.entries(asObject(settings.modelSettings))) {
    const window = settingsWindow(asObject(entry).autoCompactWindow);
    if (window !== undefined) modelWindows.set(model, window);
  }
  return {
    autoCompactOff: settings.autoCompactEnabled === false || envOn("DISABLE_AUTO_COMPACT") || envOn("DISABLE_COMPACT"),
    disable1m: envOn("CLAUDE_CODE_DISABLE_1M_CONTEXT"),
    percentOverride: envText("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE") !== "",
    envWindow: envWindow(envText("CLAUDE_CODE_AUTO_COMPACT_WINDOW")),
    window: settingsWindow(settings.autoCompactWindow),
    modelWindows,
  };
}

function modelSettingsWindow(model: string, windows: ReadonlyMap<string, number> | undefined): number | undefined {
  if (!windows || windows.size === 0) return undefined;
  const plainId = (id: string): string => id.toLowerCase().replace("[1m]", "");
  const version = parseClaudeModelVersion(model);
  for (const [key, window] of windows) {
    if (plainId(key) === plainId(model)) return window;
    const keyVersion = version ? parseClaudeModelVersion(key) : null;
    if (
      version && keyVersion &&
      version.family === keyVersion.family && version.major === keyVersion.major && version.minor === keyVersion.minor
    ) {
      return window;
    }
  }
  return undefined;
}

export interface ClaudeWindowInput {
  readonly model: string | undefined;
  /** Claude Code version that wrote the latest reply. */
  readonly cliVersion?: string;
  /** Window the transcript itself reports for the model (older Claude Code versions only). */
  readonly reportedWindow?: number;
  readonly usedTokens?: number;
  readonly settings?: ClaudeWindowSettings;
}

/**
 * The window `/context` and the status line count usage against: the auto-compact window, capped at the model's own window.
 *
 * A session can run on a larger window than its settings say (`--autocompact`, a resumed long conversation) and records
 * that nowhere, so usage above the computed window falls back to the model's window.
 */
export function claudeEffectiveContextWindow(input: ClaudeWindowInput): number | undefined {
  const { model, settings = {}, usedTokens = 0 } = input;
  if (!model) return undefined;
  const version = parseClaudeModelVersion(model);
  let limit = input.reportedWindow;
  if (limit === undefined) {
    limit = claudeContextWindowMax(model);
    if (limit !== undefined && version && settings.disable1m) limit = STANDARD_WINDOW;
    // An older model on its 1M variant can be logged without the `[1m]` suffix.
    if (limit !== undefined && usedTokens > limit) limit = EXTENDED_WINDOW;
  }
  if (limit === undefined || settings.autoCompactOff) return limit;

  let window =
    settings.envWindow ?? modelSettingsWindow(model, settings.modelWindows) ?? settings.window;
  if (window === undefined && version && hasNative1mWindow(version) && !settings.percentOverride) {
    const cli = parseVersion(input.cliVersion);
    const compactsAtLimit = cli && AUTO_COMPACT_400K_SINCE && compareVersions(cli, AUTO_COMPACT_400K_SINCE) < 0;
    if (!compactsAtLimit) window = AUTO_COMPACT_WINDOW;
  }
  return window === undefined || window >= limit || usedTokens > window ? limit : window;
}

export interface ClaudeWindowSettingsSource {
  /** Settings as of the last `refresh()`. */
  readonly current: ClaudeWindowSettings;
  refresh(): Promise<void>;
}

/** Window settings from the user's `settings.json`, re-read only when the file changes. */
export function createClaudeWindowSettingsSource(ctx: ClaudePathContext | undefined): ClaudeWindowSettingsSource {
  const configDir = claudeConfigDir(ctx);
  let fileKey: string | null = null;
  let current: ClaudeWindowSettings = {};
  return {
    get current() {
      return current;
    },
    async refresh() {
      const key = await lstat(join(configDir, "settings.json")).then(
        (info) => `${info.ino}:${info.size}:${info.mtimeMs}`,
        () => "missing",
      );
      if (key === fileKey) return;
      current = parseClaudeWindowSettings(await readClaudeSettingsFile(configDir));
      fileKey = key;
    },
  };
}
