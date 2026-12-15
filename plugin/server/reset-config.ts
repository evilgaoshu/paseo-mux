import type { ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { NATIVE_DEFAULT_MODEL } from "../shared/model.js";

export interface ResetOrigin {
  readonly terminalId: string;
  readonly paneId?: string;
  /** Previous Paseo session's effective model, used to detect whether `/clear` / `/new` changed it. */
  readonly model?: string;
  /** Previous Paseo session's effective thinking option, used to detect whether `/clear` / `/new` changed it. */
  readonly thinkingOption?: string;
}

const MODEL_FLAGS = new Set(["--model", "-m"]);
const THINKING_FLAGS = new Set(["--effort", "--thinking"]);
const REASONING_EFFORT_KEY = "model_reasoning_effort=";

export function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

/**
 * True when every `[flag, value]` pair in `requiredArgs` is already the active (last) setting
 * for that flag in `argv` (handles `--flag value` and `--flag=value`, stopping at `--`).
 */
export function argvAlreadyHasFlagPairs(
  argv: readonly string[] | null | undefined,
  requiredArgs: readonly string[],
): boolean {
  if (requiredArgs.length === 0) return true;
  if (!argv || argv.length < 2 || requiredArgs.length % 2 !== 0) return false;
  for (let p = 0; p < requiredArgs.length; p += 2) {
    const flag = requiredArgs[p]!;
    const value = requiredArgs[p + 1]!;
    if (!flag.startsWith("-")) return false;
    const eqIndex = value.indexOf("=");
    const keyPrefix = eqIndex > 0 ? value.slice(0, eqIndex + 1) : null;
    let lastValue: string | undefined;
    for (let i = 1; i < argv.length; i++) {
      const token = argv[i]!;
      if (token === "--") break;
      if (token === flag && i + 1 < argv.length) {
        const nextVal = argv[i + 1]!;
        if (!keyPrefix || nextVal.startsWith(keyPrefix)) {
          lastValue = nextVal;
        }
        i++;
      } else if (flag.startsWith("--") && token.startsWith(`${flag}=`)) {
        const eqVal = token.slice(flag.length + 1);
        if (!keyPrefix || eqVal.startsWith(keyPrefix)) {
          lastValue = eqVal;
        }
      }
    }
    if (lastValue !== value) return false;
  }
  return true;
}

function argvHasActiveModelFlag(argv: readonly string[]): boolean {
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") break;
    if (MODEL_FLAGS.has(token) || token.startsWith("--model=") || token.startsWith("-m=")) {
      return true;
    }
  }
  return false;
}

function argvHasActiveThinkingFlag(argv: readonly string[]): boolean {
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") break;
    if (THINKING_FLAGS.has(token) || token.startsWith("--effort=") || token.startsWith("--thinking=")) {
      return true;
    }
    if (
      (token === "-c" || token === "--config") &&
      i + 1 < argv.length &&
      argv[i + 1]!.startsWith(REASONING_EFFORT_KEY)
    ) {
      return true;
    }
    if (token.startsWith(`--config=${REASONING_EFFORT_KEY}`) || token.startsWith(`-c=${REASONING_EFFORT_KEY}`)) {
      return true;
    }
  }
  return false;
}

/**
 * True when `config` does not require changing model or thinking/effort relative to the running
 * session (so Stage 1 in-process `/clear` or `/new` preserves the user's configuration without
 * killing and restarting the agent).
 */
export function isLaunchConfigUnchangedForInProcessReset(
  launchArgsFn: (config: ProviderSessionConfig) => string[],
  config: ProviderSessionConfig,
  origin: ResetOrigin,
  leaderArgv: readonly string[] | null | undefined,
): boolean {
  const requestedModel = typeof config.model === "string" ? config.model.trim() : "";
  const originModel = typeof origin.model === "string" ? origin.model.trim() : "";

  let modelUnchanged: boolean;
  if (!requestedModel) {
    modelUnchanged = true;
  } else {
    const requestedModelArgs =
      requestedModel === NATIVE_DEFAULT_MODEL ? [] : launchArgsFn({ ...config, thinkingOption: undefined });
    if (originModel) {
      const originModelArgs =
        originModel === NATIVE_DEFAULT_MODEL
          ? []
          : launchArgsFn({ ...config, model: originModel, thinkingOption: undefined });
      modelUnchanged = sameStringArray(requestedModelArgs, originModelArgs);
    } else if (requestedModelArgs.length > 0) {
      modelUnchanged = argvAlreadyHasFlagPairs(leaderArgv, requestedModelArgs);
    } else {
      modelUnchanged = Boolean(leaderArgv && leaderArgv.length > 0 && !argvHasActiveModelFlag(leaderArgv));
    }
  }

  const requestedThinking = typeof config.thinkingOption === "string" ? config.thinkingOption.trim() : "";
  const originThinking = typeof origin.thinkingOption === "string" ? origin.thinkingOption.trim() : "";

  let thinkingUnchanged: boolean;
  if (!requestedThinking) {
    thinkingUnchanged = true;
  } else {
    const requestedThinkingArgs = launchArgsFn({ ...config, model: undefined });
    if (originThinking) {
      const originThinkingArgs = launchArgsFn({ ...config, model: undefined, thinkingOption: originThinking });
      thinkingUnchanged = sameStringArray(requestedThinkingArgs, originThinkingArgs);
    } else if (requestedThinkingArgs.length > 0) {
      thinkingUnchanged = argvAlreadyHasFlagPairs(leaderArgv, requestedThinkingArgs);
    } else {
      thinkingUnchanged = Boolean(leaderArgv && leaderArgv.length > 0 && !argvHasActiveThinkingFlag(leaderArgv));
    }
  }

  return modelUnchanged && thinkingUnchanged;
}

/**
 * When a Stage 2 restart explicitly selects a model or thinking value that maps to empty launch args
 * (e.g. `native-default` or a thinking-off value without a CLI flag), strip the corresponding prior
 * override flags from `leaderArgv` so `stripSessionArgsFromArgv` does not carry the old override forward.
 */
export function stripClearedConfigFlagsFromArgv(
  launchArgsFn: (config: ProviderSessionConfig) => string[],
  config: ProviderSessionConfig,
  leaderArgv: readonly string[] | null | undefined,
): readonly string[] | null | undefined {
  if (!leaderArgv || leaderArgv.length < 2) return leaderArgv;
  const requestedModel = typeof config.model === "string" ? config.model.trim() : "";
  const requestedThinking = typeof config.thinkingOption === "string" ? config.thinkingOption.trim() : "";
  const clearModel =
    requestedModel.length > 0 &&
    (requestedModel === NATIVE_DEFAULT_MODEL || launchArgsFn({ ...config, thinkingOption: undefined }).length === 0);
  const clearThinking =
    requestedThinking.length > 0 && launchArgsFn({ ...config, model: undefined }).length === 0;
  if (!clearModel && !clearThinking) return leaderArgv;

  const filtered: string[] = [leaderArgv[0]!];
  for (let i = 1; i < leaderArgv.length; i++) {
    const token = leaderArgv[i]!;
    if (token === "--") {
      for (let j = i; j < leaderArgv.length; j++) filtered.push(leaderArgv[j]!);
      break;
    }
    if (clearModel) {
      if (MODEL_FLAGS.has(token)) {
        if (i + 1 < leaderArgv.length) i++;
        continue;
      }
      if (token.startsWith("--model=") || token.startsWith("-m=")) continue;
    }
    if (clearThinking) {
      if (THINKING_FLAGS.has(token)) {
        if (i + 1 < leaderArgv.length) i++;
        continue;
      }
      if (token.startsWith("--effort=") || token.startsWith("--thinking=")) continue;
      if (
        (token === "-c" || token === "--config") &&
        i + 1 < leaderArgv.length &&
        leaderArgv[i + 1]!.startsWith(REASONING_EFFORT_KEY)
      ) {
        i++;
        continue;
      }
      if (token.startsWith(`--config=${REASONING_EFFORT_KEY}`) || token.startsWith(`-c=${REASONING_EFFORT_KEY}`)) {
        continue;
      }
    }
    filtered.push(token);
  }
  return filtered;
}

export interface InPaneResetConfigPlan {
  readonly unchanged: boolean;
  readonly canUseLiveConfigure: boolean;
  readonly configureChanges: { model?: string; thinkingLevel?: string } | null;
  readonly stage2Config: ProviderSessionConfig;
}

/**
 * Compute Stage 1 config-compatibility, safe live-configure payload (never passing `native-default`),
 * and sanitized Stage 2 launch config for an in-pane reset.
 */
export function planInPaneResetConfig(
  launchArgsFn: (config: ProviderSessionConfig) => string[],
  config: ProviderSessionConfig,
  origin: ResetOrigin,
  leaderArgv: readonly string[] | null | undefined,
): InPaneResetConfigPlan {
  const requestedModel = typeof config.model === "string" ? config.model.trim() : "";
  const configureModel = requestedModel && requestedModel !== NATIVE_DEFAULT_MODEL ? requestedModel : undefined;
  const requestedThinking = typeof config.thinkingOption === "string" ? config.thinkingOption.trim() : "";
  const configureThinking = requestedThinking || undefined;
  const unchanged = isLaunchConfigUnchangedForInProcessReset(launchArgsFn, config, origin, leaderArgv);
  const needsNativeDefaultModelRestart =
    requestedModel === NATIVE_DEFAULT_MODEL &&
    !isLaunchConfigUnchangedForInProcessReset(launchArgsFn, { ...config, thinkingOption: undefined }, origin, leaderArgv);
  const configureChanges =
    configureModel !== undefined || configureThinking !== undefined
      ? {
          ...(configureModel !== undefined ? { model: configureModel } : {}),
          ...(configureThinking !== undefined ? { thinkingLevel: configureThinking } : {}),
        }
      : null;
  const stage2Config = requestedModel === NATIVE_DEFAULT_MODEL ? { ...config, model: undefined } : config;
  return {
    unchanged,
    canUseLiveConfigure: !needsNativeDefaultModelRestart,
    configureChanges,
    stage2Config,
  };
}
