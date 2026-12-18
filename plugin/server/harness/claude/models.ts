import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { NATIVE_DEFAULT_MODEL } from "../../../shared/model.js";
import type { HarnessConfig, HarnessHostContext, HarnessModel } from "../types.js";
import { claudeModeLaunchArgs } from "./modes.js";
import { claudeConfigDir } from "./paths.js";

const MAX_SETTINGS_BYTES = 256 * 1024;
const SAFE_OPEN_FLAGS =
  fsConstants.O_RDONLY |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);

const SAFE_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,127}$/;

export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const CLAUDE_HAIKU_EFFORTS = ["low", "medium", "high"] as const;
const CLAUDE_EFFORT_SET = new Set<string>(CLAUDE_EFFORTS);

export const CLAUDE_THINKING_LABELS: Readonly<Record<string, string>> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra",
  max: "Max",
};

interface ClaudeAliasSpec {
  id: string;
  label: string;
  description?: string;
  contextWindow: number;
  thinkingLevels: readonly string[];
}

const STANDARD_CLAUDE_ALIASES: readonly ClaudeAliasSpec[] = [
  { id: "sonnet", label: "Claude Sonnet", contextWindow: 200_000, thinkingLevels: CLAUDE_EFFORTS },
  { id: "opus", label: "Claude Opus", contextWindow: 200_000, thinkingLevels: CLAUDE_EFFORTS },
  { id: "haiku", label: "Claude Haiku", contextWindow: 200_000, thinkingLevels: CLAUDE_HAIKU_EFFORTS },
  { id: "sonnet[1m]", label: "Claude Sonnet (1M)", contextWindow: 1_000_000, thinkingLevels: CLAUDE_EFFORTS },
  { id: "opus[1m]", label: "Claude Opus (1M)", contextWindow: 1_000_000, thinkingLevels: CLAUDE_EFFORTS },
  {
    id: "opusplan",
    label: "Opus Plan",
    description: "Opus for planning, Sonnet for execution",
    contextWindow: 200_000,
    thinkingLevels: CLAUDE_EFFORTS,
  },
];

const STANDARD_ALIAS_MAP = new Map<string, ClaudeAliasSpec>(
  STANDARD_CLAUDE_ALIASES.map((spec) => [spec.id.toLowerCase(), spec]),
);

/** Validate a model ID before passing it to `claude --model`. */
export function isSafeClaudeModelId(value: string): boolean {
  return SAFE_MODEL_ID_RE.test(value);
}

/** Build `claude` launch CLI arguments from a Paseo session config. */
export function claudeLaunchArgs(config: Pick<ProviderSessionConfig, "model" | "thinkingOption" | "mode">): string[] {
  const args: string[] = [];
  const model = typeof config.model === "string" ? config.model.trim() : "";
  if (model && model !== NATIVE_DEFAULT_MODEL && isSafeClaudeModelId(model)) {
    args.push("--model", model);
  }
  const effort = typeof config.thinkingOption === "string" ? config.thinkingOption.trim().toLowerCase() : "";
  if (effort && CLAUDE_EFFORT_SET.has(effort)) {
    args.push("--effort", effort);
  }
  args.push(...claudeModeLaunchArgs(config.mode));
  return args;
}

interface ParsedClaudeSettings {
  model: string | null;
  effortLevel: string | null;
  availableModels: string[];
}

async function readClaudeSettings(configDir: string): Promise<ParsedClaudeSettings> {
  const empty: ParsedClaudeSettings = { model: null, effortLevel: null, availableModels: [] };
  let handle: FileHandle | null = null;
  try {
    handle = await open(join(configDir, "settings.json"), SAFE_OPEN_FLAGS);
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0 || info.size > MAX_SETTINGS_BYTES) return empty;
    const parsed: unknown = JSON.parse(await handle.readFile("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return empty;
    const record = parsed as Record<string, unknown>;
    const rawModel = typeof record.model === "string" ? record.model.trim() : "";
    const model = rawModel && isSafeClaudeModelId(rawModel) ? rawModel : null;
    const rawEffort = typeof record.effortLevel === "string" ? record.effortLevel.trim().toLowerCase() : "";
    const effortLevel = rawEffort && CLAUDE_EFFORT_SET.has(rawEffort) ? rawEffort : null;
    const availableModels: string[] = [];
    if (Array.isArray(record.availableModels)) {
      for (const item of record.availableModels) {
        if (typeof item !== "string") continue;
        const id = item.trim();
        if (id && isSafeClaudeModelId(id)) availableModels.push(id);
      }
    }
    return { model, effortLevel, availableModels };
  } catch {
    return empty;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function buildClaudeModel(id: string, defaultEffort: string): HarnessModel {
  const known = STANDARD_ALIAS_MAP.get(id.toLowerCase());
  if (known) {
    const thinkingLevels = known.thinkingLevels;
    const defaultThinkingLevel = thinkingLevels.includes(defaultEffort) ? defaultEffort : thinkingLevels.at(-1);
    return {
      id: known.id,
      label: known.label,
      ...(known.description ? { description: known.description } : {}),
      thinkingLevels,
      allowThinkingOff: false,
      thinkingLevelLabels: CLAUDE_THINKING_LABELS,
      ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
      contextWindow: known.contextWindow,
    };
  }
  const has1m = /(?:^|[-_\s[])1m(?:\]|$)/i.test(id);
  const thinkingLevels: readonly string[] = /haiku/i.test(id) ? CLAUDE_HAIKU_EFFORTS : CLAUDE_EFFORTS;
  const defaultThinkingLevel = thinkingLevels.includes(defaultEffort) ? defaultEffort : thinkingLevels.at(-1);
  return {
    id,
    label: id,
    thinkingLevels,
    allowThinkingOff: false,
    thinkingLevelLabels: CLAUDE_THINKING_LABELS,
    ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
    ...(has1m ? { contextWindow: 1_000_000 } : {}),
  };
}

/** Build a Claude Code model catalog from local settings/env and standard Claude Code aliases. */
export function buildClaudeCatalog(options: {
  configuredModel?: string | null;
  configuredEffort?: string | null;
  availableModels?: readonly string[];
}): HarnessConfig {
  const rawModel = options.configuredModel?.trim() ?? "";
  const configuredModel = rawModel && isSafeClaudeModelId(rawModel) ? rawModel : null;
  const rawEffort = options.configuredEffort?.trim().toLowerCase() ?? "";
  const defaultEffort = rawEffort && CLAUDE_EFFORT_SET.has(rawEffort) ? rawEffort : "high";

  const models: HarnessModel[] = [];
  const seen = new Set<string>();
  const addId = (id: string): void => {
    const key = id.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    models.push(buildClaudeModel(id, defaultEffort));
  };

  const hasExplicitAvailable = (options.availableModels?.length ?? 0) > 0;
  if (hasExplicitAvailable) {
    if (configuredModel) addId(configuredModel);
    for (const id of options.availableModels ?? []) addId(id);
  } else {
    if (configuredModel && !STANDARD_ALIAS_MAP.has(configuredModel.toLowerCase())) {
      addId(configuredModel);
    }
    if (!configuredModel) {
      models.push({
        id: NATIVE_DEFAULT_MODEL,
        label: "Configured default",
        description: "Claude Code default model",
        thinkingLevels: CLAUDE_EFFORTS,
        allowThinkingOff: false,
        thinkingLevelLabels: CLAUDE_THINKING_LABELS,
        defaultThinkingLevel: defaultEffort,
      });
      seen.add(NATIVE_DEFAULT_MODEL);
    }
    for (const alias of STANDARD_CLAUDE_ALIASES) addId(alias.id);
  }

  const matchedDefault = configuredModel
    ? models.find((m) => m.id.toLowerCase() === configuredModel.toLowerCase())?.id ?? models[0]!.id
    : models[0]!.id;
  const defaultThinking = models.find((m) => m.id === matchedDefault)?.defaultThinkingLevel ?? defaultEffort;

  return {
    model: matchedDefault,
    thinkingLevel: defaultThinking,
    models,
  };
}

/** Discover Claude Code models and effort levels from `~/.claude/settings.json` / env + standard CLI aliases. */
export async function readClaudeCatalog(ctx?: { cwd?: string; host?: HarnessHostContext }): Promise<HarnessConfig> {
  const env = ctx?.host?.env ?? process.env;
  const configDir = claudeConfigDir({ cwd: ctx?.cwd, home: ctx?.host?.home, env });
  const settings = await readClaudeSettings(configDir);
  const envModel = typeof env.ANTHROPIC_MODEL === "string" && env.ANTHROPIC_MODEL.trim() ? env.ANTHROPIC_MODEL.trim() : null;
  const envEffort =
    typeof env.CLAUDE_CODE_EFFORT_LEVEL === "string" && env.CLAUDE_CODE_EFFORT_LEVEL.trim()
      ? env.CLAUDE_CODE_EFFORT_LEVEL.trim()
      : null;

  return buildClaudeCatalog({
    configuredModel: envModel ?? settings.model,
    configuredEffort: envEffort ?? settings.effortLevel,
    availableModels: settings.availableModels,
  });
}

async function fileStatKey(path: string): Promise<string> {
  try {
    const info = await lstat(path);
    return `${info.size}:${info.mtimeMs}`;
  } catch {
    return "missing";
  }
}

/** Compute a deterministic cache key for Claude Code's local catalog inputs. */
export async function claudeCatalogCacheKey(options: {
  scope: "global" | "workspace";
  cwd?: string;
  host?: HarnessHostContext;
}): Promise<string> {
  const env = options.host?.env ?? process.env;
  const cwd = options.scope === "workspace" ? options.cwd : undefined;
  const configDir = claudeConfigDir({ cwd, home: options.host?.home, env });
  const envModel = typeof env.ANTHROPIC_MODEL === "string" ? env.ANTHROPIC_MODEL.trim() : "";
  const envEffort = typeof env.CLAUDE_CODE_EFFORT_LEVEL === "string" ? env.CLAUDE_CODE_EFFORT_LEVEL.trim() : "";
  const settingsStat = await fileStatKey(join(configDir, "settings.json"));
  return createHash("sha256")
    .update(JSON.stringify(["claude/2", configDir, envModel, envEffort, settingsStat]))
    .digest("hex");
}
