import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { NATIVE_DEFAULT_MODEL } from "../../../shared/model.js";
import type { HarnessConfig, HarnessHostContext, HarnessModel } from "../types.js";
import { codexModeLaunchArgs } from "./modes.js";
import { codexHome } from "./paths.js";

const MAX_MODELS_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_CONFIG_TOML_BYTES = 256 * 1024;
const SAFE_OPEN_FLAGS =
  fsConstants.O_RDONLY |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);

const SAFE_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,127}$/;
const CODEX_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;
const CODEX_EFFORT_SET = new Set<string>(CODEX_EFFORTS);
const DEFAULT_CODEX_EFFORTS = ["low", "medium", "high", "xhigh"] as const;

export const CODEX_THINKING_LABELS: Readonly<Record<string, string>> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra",
  max: "Max",
  ultra: "Ultra",
};

/** Validate a model ID before passing it to `codex --model`. */
export function isSafeCodexModelId(value: string): boolean {
  return SAFE_MODEL_ID_RE.test(value);
}

/** Build `codex` launch CLI arguments from a Paseo session config. */
export function codexLaunchArgs(config: Pick<ProviderSessionConfig, "model" | "thinkingOption" | "mode">): string[] {
  const args: string[] = [];
  const model = typeof config.model === "string" ? config.model.trim() : "";
  if (model && model !== NATIVE_DEFAULT_MODEL && isSafeCodexModelId(model)) {
    args.push("--model", model);
  }
  const rawThinking = typeof config.thinkingOption === "string" ? config.thinkingOption.trim().toLowerCase() : "";
  const effort = rawThinking === "off" ? "none" : rawThinking;
  if (effort && CODEX_EFFORT_SET.has(effort)) {
    args.push("-c", `model_reasoning_effort=${effort}`);
  }
  args.push(...codexModeLaunchArgs(config.mode));
  return args;
}

async function readSafeTextFile(filePath: string, maxBytes: number): Promise<string | null> {
  let handle: FileHandle | null = null;
  try {
    handle = await open(filePath, SAFE_OPEN_FLAGS);
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0 || info.size > maxBytes) return null;
    return await handle.readFile("utf8");
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Parse top-level `model` and `model_reasoning_effort` string values from Codex `config.toml`. */
export function parseCodexConfigToml(raw: string): { model: string | null; reasoningEffort: string | null } {
  let model: string | null = null;
  let reasoningEffort: string | null = null;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    // Stop at the first TOML [section] so profile/table keys don't override root defaults.
    if (trimmed.startsWith("[")) break;
    const match = /^(model|model_reasoning_effort)\s*=\s*(?:"([^"\\]*)"|'([^']*)')/.exec(trimmed);
    if (!match) continue;
    const value = (match[2] ?? match[3] ?? "").trim();
    if (!value) continue;
    if (match[1] === "model" && isSafeCodexModelId(value)) {
      model = value;
    } else if (match[1] === "model_reasoning_effort") {
      const normalized = value.toLowerCase();
      if (CODEX_EFFORT_SET.has(normalized)) reasoningEffort = normalized;
    }
  }
  return { model, reasoningEffort };
}

interface RawCodexCacheModel {
  slug?: unknown;
  display_name?: unknown;
  description?: unknown;
  visibility?: unknown;
  priority?: unknown;
  context_window?: unknown;
  default_reasoning_level?: unknown;
  supported_reasoning_levels?: unknown;
}

/** Parse Codex `models_cache.json` + optional `config.toml` defaults into a `HarnessConfig`. */
export function parseCodexModelsCache(
  rawJson: string | null,
  defaults: { model?: string | null; reasoningEffort?: string | null } = {},
): HarnessConfig | null {
  const configuredModel = defaults.model?.trim() && isSafeCodexModelId(defaults.model.trim())
    ? defaults.model.trim()
    : null;
  const configuredEffort = defaults.reasoningEffort?.trim().toLowerCase() ?? null;
  const validConfiguredEffort = configuredEffort && CODEX_EFFORT_SET.has(configuredEffort) ? configuredEffort : null;

  const entries: Array<{ priority: number; index: number; model: HarnessModel }> = [];
  const seen = new Set<string>();

  if (rawJson) {
    try {
      const parsed: unknown = JSON.parse(rawJson);
      const rawModels =
        parsed && typeof parsed === "object" && !Array.isArray(parsed) && Array.isArray((parsed as { models?: unknown }).models)
          ? ((parsed as { models: RawCodexCacheModel[] }).models)
          : [];

      for (let index = 0; index < rawModels.length; index++) {
        const entry = rawModels[index];
        if (!entry || typeof entry !== "object") continue;
        const slug = typeof entry.slug === "string" ? entry.slug.trim() : "";
        if (!slug || !isSafeCodexModelId(slug) || seen.has(slug)) continue;
        const visibility = typeof entry.visibility === "string" ? entry.visibility.trim().toLowerCase() : "list";
        if (visibility === "hide" && slug !== configuredModel) continue;

        seen.add(slug);
        const label =
          typeof entry.display_name === "string" && entry.display_name.trim()
            ? entry.display_name.trim()
            : slug;
        const description =
          typeof entry.description === "string" && entry.description.trim()
            ? entry.description.trim()
            : undefined;
        const contextWindow =
          typeof entry.context_window === "number" && Number.isFinite(entry.context_window) && entry.context_window > 0
            ? Math.round(entry.context_window)
            : undefined;

        const thinkingLevels: string[] = [];
        const seenEfforts = new Set<string>();
        if (Array.isArray(entry.supported_reasoning_levels)) {
          for (const item of entry.supported_reasoning_levels) {
            const rawEffort =
              typeof item === "string"
                ? item
                : item && typeof item === "object" && typeof (item as { effort?: unknown }).effort === "string"
                  ? (item as { effort: string }).effort
                  : "";
            const effort = rawEffort.trim().toLowerCase();
            if (effort && CODEX_EFFORT_SET.has(effort) && !seenEfforts.has(effort)) {
              seenEfforts.add(effort);
              thinkingLevels.push(effort);
            }
          }
        }

        const entryDefaultEffort =
          typeof entry.default_reasoning_level === "string"
            ? entry.default_reasoning_level.trim().toLowerCase()
            : "";
        const defaultThinkingLevel =
          slug === configuredModel && validConfiguredEffort && thinkingLevels.includes(validConfiguredEffort)
            ? validConfiguredEffort
            : entryDefaultEffort && thinkingLevels.includes(entryDefaultEffort)
              ? entryDefaultEffort
              : thinkingLevels[0];

        const priority =
          typeof entry.priority === "number" && Number.isFinite(entry.priority)
            ? entry.priority
            : Number.MAX_SAFE_INTEGER;

        entries.push({
          priority,
          index,
          model: {
            id: slug,
            label,
            ...(description ? { description } : {}),
            thinkingLevels,
            allowThinkingOff: false,
            ...(thinkingLevels.length > 0 ? { thinkingLevelLabels: CODEX_THINKING_LABELS } : {}),
            ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
            ...(contextWindow !== undefined ? { contextWindow } : {}),
          },
        });
      }
    } catch {
      // Ignore malformed cache JSON and fall back to config.toml default if available.
    }
  }

  entries.sort((a, b) => a.priority - b.priority || a.index - b.index);
  const models: HarnessModel[] = entries.map((entry) => entry.model);

  if (configuredModel && !seen.has(configuredModel)) {
    const thinkingLevels: string[] = [...DEFAULT_CODEX_EFFORTS];
    if (validConfiguredEffort && !thinkingLevels.includes(validConfiguredEffort)) {
      thinkingLevels.push(validConfiguredEffort);
    }
    models.unshift({
      id: configuredModel,
      label: configuredModel,
      thinkingLevels,
      allowThinkingOff: false,
      thinkingLevelLabels: CODEX_THINKING_LABELS,
      defaultThinkingLevel: validConfiguredEffort ?? "medium",
    });
  }

  if (models.length === 0) return null;

  const defaultModel = configuredModel && models.some((m) => m.id === configuredModel) ? configuredModel : models[0]!.id;
  const defaultThinking = models.find((m) => m.id === defaultModel)?.defaultThinkingLevel ?? null;

  return {
    model: defaultModel,
    thinkingLevel: defaultThinking,
    models,
  };
}

/** Discover available Codex models and reasoning effort levels from local Codex state (`models_cache.json` + `config.toml`). */
export async function readCodexCatalog(ctx?: { host?: HarnessHostContext }): Promise<HarnessConfig | null> {
  const base = codexHome(ctx?.host);
  const [rawCache, rawConfig] = await Promise.all([
    readSafeTextFile(join(base, "models_cache.json"), MAX_MODELS_CACHE_BYTES),
    readSafeTextFile(join(base, "config.toml"), MAX_CONFIG_TOML_BYTES),
  ]);
  const defaults = rawConfig ? parseCodexConfigToml(rawConfig) : { model: null, reasoningEffort: null };
  return parseCodexModelsCache(rawCache, defaults);
}

async function fileStatKey(path: string): Promise<string> {
  try {
    const info = await lstat(path);
    return `${info.size}:${info.mtimeMs}`;
  } catch {
    return "missing";
  }
}

/** Compute a deterministic cache key for Codex's local catalog inputs (`models_cache.json` + `config.toml`). */
export async function codexCatalogCacheKey(options?: {
  scope?: "global" | "workspace";
  cwd?: string;
  host?: HarnessHostContext;
}): Promise<string> {
  const base = codexHome(options?.host);
  const [modelsCacheStat, configTomlStat] = await Promise.all([
    fileStatKey(join(base, "models_cache.json")),
    fileStatKey(join(base, "config.toml")),
  ]);
  return createHash("sha256")
    .update(JSON.stringify(["codex/2", base, modelsCacheStat, configTomlStat]))
    .digest("hex");
}
