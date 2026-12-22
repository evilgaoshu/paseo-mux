import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { NATIVE_DEFAULT_MODEL } from "../../../shared/model.js";
import type { HarnessConfig, HarnessHostContext, HarnessModel } from "../types.js";
import { agyModeLaunchArgs } from "./modes.js";
import { agyDataDir } from "./paths.js";
import { buildAgyUsageEnv, resolveAgyBinary, type AgyExecFn } from "./quota.js";

const AGY_MODELS_TIMEOUT_MS = 15_000;
const MAX_SETTINGS_BYTES = 128 * 1024;
const SAFE_OPEN_FLAGS =
  fsConstants.O_RDONLY |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const SAFE_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,127}$/;
const EFFORT_ID_SUFFIX_RE = /^(.+)-(minimal|low|medium|high|xhigh|max)$/i;
const EFFORT_LABEL_SUFFIX_RE = /^(.*?)\s*\((Minimal|Low|Medium|High|XHigh|Max)\)$/i;

const AGY_THINKING_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
const AGY_LAUNCH_EFFORTS = new Set<string>(["none", ...AGY_THINKING_ORDER]);

export const AGY_THINKING_LABELS: Readonly<Record<string, string>> = {
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra",
  max: "Max",
};

interface RawAgyModelRow {
  id: string;
  label: string;
}

interface GroupedAgyModel {
  id: string;
  label: string;
  efforts: Set<string>;
  rawIds: Map<string, string>;
  rawLabels: Map<string, string>;
}

/** Default auto-compact window that `agy /context` counts usage against on 1M-window models. */
export const AGY_DEFAULT_AUTO_COMPACT_WINDOW = 512_000;

/** Resolve known native context window size (in tokens) for an Antigravity model ID. */
export function agyContextWindowMaxTokens(model: string | undefined): number | undefined {
  if (!model) return undefined;
  const normalized = model.trim().toLowerCase().replace(/^[^/]+\//, "");
  if (normalized.startsWith("gemini-") || normalized === "gemini") return 1_000_000;
  if (normalized.startsWith("claude-") || normalized === "claude") {
    return /(?:^|[-_\s[])1m(?:\]|$)/.test(normalized) ? 1_000_000 : 200_000;
  }
  if (/^(?:gpt-|o3(?:\b|[-_])|o4(?:\b|[-_]))/.test(normalized)) return 200_000;
  return undefined;
}

/**
 * Parse `AGY_CLI_AUTO_COMPACT_OVERRIDE` (`800000`, `800K`, `1M`, or `80%`) against a model's native window.
 * Invalid or non-positive values return `undefined`.
 */
export function parseAgyAutoCompactOverride(value: string | undefined, modelLimit: number): number | undefined {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed || !Number.isFinite(modelLimit) || modelLimit <= 0) return undefined;
  const pctMatch = /^(\d+(?:\.\d+)?)%$/.exec(trimmed);
  if (pctMatch) {
    const pct = Number(pctMatch[1]);
    if (!Number.isFinite(pct) || pct <= 0 || pct > 100) return undefined;
    return Math.min(modelLimit, Math.max(1, Math.round((modelLimit * pct) / 100)));
  }
  const absMatch = /^(\d+(?:\.\d+)?)([km]?)$/i.exec(trimmed);
  if (!absMatch) return undefined;
  const unit = absMatch[2]!.toLowerCase();
  const tokens = Math.round(Number(absMatch[1]) * (unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1));
  return Number.isSafeInteger(tokens) && tokens > 0 ? Math.min(modelLimit, tokens) : undefined;
}

export interface AgyWindowInput {
  readonly model: string | undefined;
  readonly usedTokens?: number;
  /** Value of `AGY_CLI_AUTO_COMPACT_OVERRIDE` from the local host environment, when known. */
  readonly autoCompactOverride?: string;
}

/**
 * The window `agy /context` counts usage against: the auto-compact window (`512k` server default or
 * `AGY_CLI_AUTO_COMPACT_OVERRIDE`), capped at the model's native window.
 *
 * A pane started in a shell with a higher `AGY_CLI_AUTO_COMPACT_OVERRIDE` is not visible to the daemon,
 * so usage above the assumed window falls back to the model's native window.
 */
export function agyEffectiveContextWindow(input: AgyWindowInput): number | undefined {
  const limit = agyContextWindowMaxTokens(input.model);
  if (limit === undefined) return undefined;
  const usedTokens = input.usedTokens ?? 0;
  const override = parseAgyAutoCompactOverride(input.autoCompactOverride, limit);
  const window = override ?? Math.min(limit, AGY_DEFAULT_AUTO_COMPACT_WINDOW);
  return window >= limit || usedTokens > window ? limit : window;
}

/**
 * Split an effort-suffixed Antigravity model ID (e.g. `gemini-4-neon-high`) into its canonical
 * base model ID (`gemini-4-neon`) and lowercase thinking level (`high`). Bare effort tokens
 * (`high`) or provider-only prefixes (`provider/-high`) are left intact.
 */
export function splitAgyModelEffort(
  rawModel: string | null | undefined,
): { model?: string; thinkingLevel?: string } {
  const trimmed = typeof rawModel === "string" ? rawModel.trim() : "";
  if (!trimmed) return {};
  const match = EFFORT_ID_SUFFIX_RE.exec(trimmed);
  if (match && !match[1]!.endsWith("/")) {
    return { model: match[1]!, thinkingLevel: match[2]!.toLowerCase() };
  }
  return { model: trimmed };
}

/**
 * Normalize an Antigravity model + thinkingOption pair into the canonical grouped catalog model ID
 * and thinking level. Exact catalog matches are preserved; explicit `thinkingOption` wins over an
 * inferred model suffix.
 */
export function normalizeAgyModelConfig(
  selection: { model?: string | null; thinkingOption?: string | null },
  catalogModels?: readonly HarnessModel[] | null,
): { model?: string; thinkingOption?: string } {
  const rawModel = typeof selection.model === "string" ? selection.model.trim() : "";
  const rawThinking = typeof selection.thinkingOption === "string" ? selection.thinkingOption.trim() : "";
  const explicitThinking = rawThinking || undefined;
  if (!rawModel || rawModel === NATIVE_DEFAULT_MODEL) {
    return explicitThinking ? { thinkingOption: explicitThinking } : {};
  }
  if (catalogModels?.some((candidate) => candidate.id === rawModel)) {
    return {
      model: rawModel,
      ...(explicitThinking ? { thinkingOption: explicitThinking } : {}),
    };
  }
  const split = splitAgyModelEffort(rawModel);
  const model = split.model ?? rawModel;
  const thinkingOption = explicitThinking ?? split.thinkingLevel;
  return {
    model,
    ...(thinkingOption ? { thinkingOption } : {}),
  };
}

/** Validate a model ID before passing it to `agy --model`. */
export function isSafeAgyModelId(value: string): boolean {
  return SAFE_MODEL_ID_RE.test(value);
}

/** Build `agy` launch CLI arguments from a Paseo session config. */
export function agyLaunchArgs(config: Pick<ProviderSessionConfig, "model" | "thinkingOption" | "mode">): string[] {
  const normalized = normalizeAgyModelConfig(config);
  const args: string[] = [];
  const model = normalized.model ?? "";
  if (model && model !== NATIVE_DEFAULT_MODEL && isSafeAgyModelId(model)) {
    args.push("--model", model);
  }
  const rawThinking = (normalized.thinkingOption ?? "").trim().toLowerCase();
  const effort = rawThinking === "off" ? "none" : rawThinking;
  if (effort && AGY_LAUNCH_EFFORTS.has(effort)) {
    args.push("--effort", effort);
  }
  args.push(...agyModeLaunchArgs(config.mode));
  return args;
}

function parseRawModelRows(stdout: string): RawAgyModelRow[] {
  const rows: RawAgyModelRow[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    // Strip spinner carriage-return prefixes and ANSI escapes if any leaked into stdout.
    const segment = rawLine.includes("\r") ? rawLine.slice(rawLine.lastIndexOf("\r") + 1) : rawLine;
    const cleaned = segment.replace(ANSI_RE, "").trim();
    if (!cleaned) continue;
    let id = "";
    let label = "";
    const tabIdx = cleaned.indexOf("\t");
    if (tabIdx > 0) {
      id = cleaned.slice(0, tabIdx).trim();
      label = cleaned.slice(tabIdx + 1).trim();
    } else {
      const split = /^(\S+)\s{2,}(.+)$/.exec(cleaned);
      if (!split) continue;
      id = split[1]!.trim();
      label = split[2]!.trim();
    }
    if (!isSafeAgyModelId(id) || seen.has(id)) continue;
    seen.add(id);
    rows.push({ id, label: label || id });
  }
  return rows;
}

function defaultEffortFor(efforts: readonly string[]): string | undefined {
  if (efforts.length === 0) return undefined;
  if (efforts.includes("high")) return "high";
  if (efforts.includes("medium")) return "medium";
  return efforts[0];
}

/**
 * Parse `agy models` stdout (`<id>\t<label>` lines) into a grouped `HarnessConfig`,
 * collapsing effort variants (e.g. `gemini-4-neon-{low,medium,high,xhigh}`) into a
 * base model with per-model `thinkingLevels` while leaving non-effort variants intact.
 */
export function parseAgyModelsOutput(
  stdout: string,
  options: { configuredModel?: string | null } = {},
): HarnessConfig | null {
  const rows = parseRawModelRows(stdout);
  if (rows.length === 0) return null;

  const groups = new Map<string, GroupedAgyModel>();
  const orderedKeys: string[] = [];

  for (const row of rows) {
    const split = splitAgyModelEffort(row.id);
    const labelMatch = EFFORT_LABEL_SUFFIX_RE.exec(row.label);
    const isEffortVariant =
      split.thinkingLevel !== undefined &&
      split.model !== undefined &&
      labelMatch !== null &&
      split.thinkingLevel === labelMatch[2]!.toLowerCase();

    const baseId = isEffortVariant ? split.model! : row.id;
    const baseLabel = isEffortVariant ? labelMatch[1]!.trim() || baseId : row.label;
    const effort = isEffortVariant ? split.thinkingLevel! : null;

    let group = groups.get(baseId);
    if (!group) {
      group = {
        id: baseId,
        label: baseLabel,
        efforts: new Set<string>(),
        rawIds: new Map<string, string>(),
        rawLabels: new Map<string, string>(),
      };
      groups.set(baseId, group);
      orderedKeys.push(baseId);
    }
    if (effort) {
      group.efforts.add(effort);
      group.rawIds.set(row.id.toLowerCase(), effort);
      group.rawLabels.set(row.label.toLowerCase(), effort);
    } else {
      group.rawIds.set(row.id.toLowerCase(), "");
      group.rawLabels.set(row.label.toLowerCase(), "");
    }
  }

  let matchedModelId: string | null = null;
  let matchedEffort: string | null = null;
  const configured = options.configuredModel?.trim().toLowerCase() ?? "";
  if (configured) {
    for (const key of orderedKeys) {
      const group = groups.get(key)!;
      if (group.rawIds.has(configured)) {
        matchedModelId = group.id;
        matchedEffort = group.rawIds.get(configured) || null;
        break;
      }
      if (group.rawLabels.has(configured)) {
        matchedModelId = group.id;
        matchedEffort = group.rawLabels.get(configured) || null;
        break;
      }
      if (group.id.toLowerCase() === configured || group.label.toLowerCase() === configured) {
        matchedModelId = group.id;
        break;
      }
    }
  }

  const models: HarnessModel[] = orderedKeys.map((key) => {
    const group = groups.get(key)!;
    const thinkingLevels = AGY_THINKING_ORDER.filter((level) => group.efforts.has(level));
    const defaultThinkingLevel =
      matchedModelId === group.id && matchedEffort && thinkingLevels.includes(matchedEffort as (typeof AGY_THINKING_ORDER)[number])
        ? matchedEffort
        : defaultEffortFor(thinkingLevels);
    const contextWindow = agyContextWindowMaxTokens(group.id);
    return {
      id: group.id,
      label: group.label,
      thinkingLevels,
      allowThinkingOff: false,
      ...(thinkingLevels.length > 0 ? { thinkingLevelLabels: AGY_THINKING_LABELS } : {}),
      ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    };
  });

  const defaultModel = matchedModelId ?? models[0]!.id;
  const defaultThinking =
    models.find((model) => model.id === defaultModel)?.defaultThinkingLevel ?? null;

  return {
    model: defaultModel,
    thinkingLevel: defaultThinking,
    models,
  };
}

async function readConfiguredAgyModel(host?: HarnessHostContext): Promise<string | null> {
  const settingsPath = join(agyDataDir(host), "settings.json");
  let handle: FileHandle | null = null;
  try {
    handle = await open(settingsPath, SAFE_OPEN_FLAGS);
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0 || info.size > MAX_SETTINGS_BYTES) return null;
    const raw = await handle.readFile("utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const model = (parsed as Record<string, unknown>).model;
    return typeof model === "string" && model.trim() ? model.trim() : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function defaultExecAgyModels(bin: string): AgyExecFn {
  return (args, options) =>
    new Promise((resolvePromise, reject) => {
      execFile(
        bin,
        [...args],
        {
          encoding: "utf8",
          timeout: options?.timeoutMs ?? AGY_MODELS_TIMEOUT_MS,
          maxBuffer: 1024 * 1024,
          signal: options?.signal,
          env: options?.env,
        },
        (error, stdout, stderr) => {
          if (error) {
            reject(error);
            return;
          }
          resolvePromise({ stdout: stdout ?? "", stderr: stderr ?? "" });
        },
      );
    });
}

/** Discover available Antigravity models and thinking levels by running `agy models`. */
export async function readAgyCatalog(options: {
  host?: HarnessHostContext;
  agyBin?: string;
  execAgy?: AgyExecFn;
  signal?: AbortSignal;
} = {}): Promise<HarnessConfig | null> {
  try {
    const bin = options.execAgy ? (options.agyBin ?? "agy") : await resolveAgyBinary(options.host, options.agyBin);
    const exec = options.execAgy ?? defaultExecAgyModels(bin);
    const [{ stdout }, configuredModel] = await Promise.all([
      exec(["models"], {
        signal: options.signal,
        timeoutMs: AGY_MODELS_TIMEOUT_MS,
        env: buildAgyUsageEnv(options.host),
      }),
      readConfiguredAgyModel(options.host),
    ]);
    return parseAgyModelsOutput(stdout, { configuredModel });
  } catch {
    return null;
  }
}

async function fileStatKey(path: string): Promise<string> {
  try {
    const info = await lstat(path);
    return `${info.size}:${info.mtimeMs}`;
  } catch {
    return "missing";
  }
}

/** Compute a deterministic cache key for Antigravity's resolved CLI binary and local settings file. */
export async function agyCatalogCacheKey(options?: {
  scope?: "global" | "workspace";
  cwd?: string;
  host?: HarnessHostContext;
}): Promise<string> {
  const [resolvedBin, settingsStat] = await Promise.all([
    resolveAgyBinary(options?.host).catch(() => "missing"),
    fileStatKey(join(agyDataDir(options?.host), "settings.json")),
  ]);
  return createHash("sha256")
    .update(JSON.stringify(["agy/2", resolvedBin, settingsStat]))
    .digest("hex");
}
