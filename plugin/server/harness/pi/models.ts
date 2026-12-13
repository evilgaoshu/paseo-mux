import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { NATIVE_DEFAULT_MODEL } from "../../../shared/model.js";
import type { HarnessConfig, HarnessHostContext, HarnessModel } from "../types.js";
import { piAgentDir } from "./session-path.js";

const MAX_SETTINGS_BYTES = 256 * 1024;
const MAX_MODELS_JSON_BYTES = 4 * 1024 * 1024;
const MAX_MODELS_STORE_BYTES = 8 * 1024 * 1024;
const MAX_LOCAL_MODELS = 4096;
const SAFE_OPEN_FLAGS =
  fsConstants.O_RDONLY |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);

const PI_THINKING_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
const PI_THINKING_SET = new Set<string>(["off", ...PI_THINKING_ORDER]);

export const PI_THINKING_LABELS: Readonly<Record<string, string>> = {
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra",
  max: "Max",
};

/** Build `pi` launch CLI arguments from a Paseo session config. */
export function piLaunchArgs(config: Pick<ProviderSessionConfig, "model" | "thinkingOption">): string[] {
  const args: string[] = [];
  const model = typeof config.model === "string" ? config.model.trim() : "";
  if (model && model !== NATIVE_DEFAULT_MODEL) args.push("--model", model);
  const thinking = typeof config.thinkingOption === "string" ? config.thinkingOption.trim() : "";
  if (thinking) args.push("--thinking", thinking);
  return args;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function readSafeJson(filePath: string, maxBytes: number): Promise<unknown> {
  let handle: FileHandle | null = null;
  try {
    handle = await open(filePath, SAFE_OPEN_FLAGS);
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0 || info.size > maxBytes) return null;
    return JSON.parse(await handle.readFile("utf8"));
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

interface PiSettingsDefaults {
  readonly defaultProvider: string | null;
  readonly defaultModel: string | null;
  readonly defaultThinkingLevel: string | null;
}

function parsePiSettings(raw: unknown): PiSettingsDefaults {
  if (!isRecord(raw)) return { defaultProvider: null, defaultModel: null, defaultThinkingLevel: null };
  const defaultProvider =
    typeof raw.defaultProvider === "string" && raw.defaultProvider.trim() ? raw.defaultProvider.trim() : null;
  const defaultModel =
    typeof raw.defaultModel === "string" && raw.defaultModel.trim() ? raw.defaultModel.trim() : null;
  const rawThinking =
    typeof raw.defaultThinkingLevel === "string" ? raw.defaultThinkingLevel.trim().toLowerCase() : "";
  const defaultThinkingLevel = rawThinking && PI_THINKING_SET.has(rawThinking) ? rawThinking : null;
  return { defaultProvider, defaultModel, defaultThinkingLevel };
}

function thinkingLevelsForPiModel(rawModel: Record<string, unknown>): readonly string[] {
  if (rawModel.reasoning !== true) return [];
  const rawMap = rawModel.thinkingLevelMap;
  if (isRecord(rawMap)) {
    const mapped = PI_THINKING_ORDER.filter((level) => rawMap[level] !== undefined && rawMap[level] !== null);
    if (mapped.length > 0) return mapped;
  }
  return PI_THINKING_ORDER;
}

function extractProviderModels(
  providerKey: string,
  providerEntry: unknown,
  defaultThinkingLevel: string | null,
  seen: Set<string>,
  out: HarnessModel[],
): void {
  if (!isRecord(providerEntry) || !Array.isArray(providerEntry.models)) return;
  const fallbackProvider = providerKey.trim();
  for (const item of providerEntry.models) {
    if (out.length >= MAX_LOCAL_MODELS) return;
    if (!isRecord(item)) continue;
    const rawId = typeof item.id === "string" ? item.id.trim() : "";
    if (!rawId) continue;
    const provider =
      typeof item.provider === "string" && item.provider.trim() ? item.provider.trim() : fallbackProvider;
    if (!provider) continue;
    const fullId = rawId.startsWith(`${provider}/`) ? rawId : `${provider}/${rawId}`;
    const dedupeKey = fullId.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const bareId = rawId.startsWith(`${provider}/`) ? rawId.slice(provider.length + 1) : rawId;
    const label = typeof item.name === "string" && item.name.trim() ? item.name.trim() : bareId || fullId;
    const thinkingLevels = thinkingLevelsForPiModel(item);
    const modelDefaultThinking =
      thinkingLevels.length > 0 &&
      defaultThinkingLevel &&
      (defaultThinkingLevel === "off" || thinkingLevels.includes(defaultThinkingLevel))
        ? defaultThinkingLevel
        : undefined;
    const contextWindow =
      typeof item.contextWindow === "number" && Number.isFinite(item.contextWindow) && item.contextWindow > 0
        ? Math.trunc(item.contextWindow)
        : undefined;

    out.push({
      id: fullId,
      label,
      provider,
      thinkingLevels,
      ...(thinkingLevels.length > 0 ? { thinkingLevelLabels: PI_THINKING_LABELS } : {}),
      ...(modelDefaultThinking ? { defaultThinkingLevel: modelDefaultThinking } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    });
  }
}

function resolveDefaultModelId(models: readonly HarnessModel[], defaults: PiSettingsDefaults): string | null {
  const target = defaults.defaultModel;
  if (!target) return null;
  const candidates: string[] = [];
  if (target.includes("/")) {
    candidates.push(target);
  } else if (defaults.defaultProvider) {
    candidates.push(`${defaults.defaultProvider}/${target}`);
  }
  for (const candidate of candidates) {
    const exact = models.find((model) => model.id === candidate);
    if (exact) return exact.id;
    const lower = candidate.toLowerCase();
    const ci = models.find((model) => model.id.toLowerCase() === lower);
    if (ci) return ci.id;
  }
  if (!target.includes("/")) {
    const suffix = `/${target.toLowerCase()}`;
    const matches = models.filter((model) => model.id.toLowerCase().endsWith(suffix));
    if (matches.length === 1) return matches[0]!.id;
  }
  return null;
}

/**
 * Parse Pi's local `models.json`, `models-store.json`, and `settings.json` into a `HarnessConfig`.
 * Returns `null` when no local models are defined.
 */
export function parsePiLocalCatalog(input: {
  modelsJson?: unknown;
  modelsStoreJson?: unknown;
  settingsJson?: unknown;
}): HarnessConfig | null {
  const defaults = parsePiSettings(input.settingsJson);
  const models: HarnessModel[] = [];
  const seen = new Set<string>();

  if (isRecord(input.modelsJson) && isRecord(input.modelsJson.providers)) {
    for (const [provider, entry] of Object.entries(input.modelsJson.providers)) {
      extractProviderModels(provider, entry, defaults.defaultThinkingLevel, seen, models);
    }
  }
  if (isRecord(input.modelsStoreJson)) {
    for (const [provider, entry] of Object.entries(input.modelsStoreJson)) {
      extractProviderModels(provider, entry, defaults.defaultThinkingLevel, seen, models);
    }
  }

  if (models.length === 0) return null;

  const model = resolveDefaultModelId(models, defaults);
  const thinkingLevel =
    defaults.defaultThinkingLevel && defaults.defaultThinkingLevel !== "off" ? defaults.defaultThinkingLevel : null;
  return { model, thinkingLevel, models };
}

function resolvePiAgentDir(ctx?: { cwd?: string; host?: HarnessHostContext }): string {
  const home = ctx?.host?.home ?? homedir();
  return piAgentDir({ cwd: ctx?.cwd ?? home, home, env: ctx?.host?.env });
}

/** Discover Pi models and thinking levels from local `~/.pi/agent/{models,models-store,settings}.json`. */
export async function readPiCatalog(ctx?: { cwd?: string; host?: HarnessHostContext }): Promise<HarnessConfig | null> {
  const agentDir = resolvePiAgentDir(ctx);
  const [modelsJson, modelsStoreJson, settingsJson] = await Promise.all([
    readSafeJson(join(agentDir, "models.json"), MAX_MODELS_JSON_BYTES),
    readSafeJson(join(agentDir, "models-store.json"), MAX_MODELS_STORE_BYTES),
    readSafeJson(join(agentDir, "settings.json"), MAX_SETTINGS_BYTES),
  ]);
  return parsePiLocalCatalog({ modelsJson, modelsStoreJson, settingsJson });
}

async function fileStatKey(path: string): Promise<string> {
  try {
    const info = await lstat(path);
    return `${info.size}:${info.mtimeMs}`;
  } catch {
    return "missing";
  }
}

/** Compute a deterministic cache key for Pi's local model catalog files. */
export async function piCatalogCacheKey(options?: {
  scope?: "global" | "workspace";
  cwd?: string;
  host?: HarnessHostContext;
}): Promise<string> {
  const agentDir = resolvePiAgentDir(options);
  const [modelsStat, storeStat, settingsStat] = await Promise.all([
    fileStatKey(join(agentDir, "models.json")),
    fileStatKey(join(agentDir, "models-store.json")),
    fileStatKey(join(agentDir, "settings.json")),
  ]);
  return createHash("sha256")
    .update(JSON.stringify(["pi/1", agentDir, modelsStat, storeStat, settingsStat]))
    .digest("hex");
}
