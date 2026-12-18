import type { ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { NATIVE_DEFAULT_MODEL } from "../shared/model.js";

export interface ResetOrigin {
  readonly terminalId: string;
  readonly paneId?: string;
  /** Previous Paseo session's effective model, used to detect whether `/clear` / `/new` changed it. */
  readonly model?: string;
  /** Previous Paseo session's effective thinking option, used to detect whether `/clear` / `/new` changed it. */
  readonly thinkingOption?: string;
  /** Previous Paseo session's effective permission mode, used to detect whether `/clear` / `/new` changed it. */
  readonly mode?: string;
  /**
   * The conversation an eager `/clear` already left in the pane (`origin-pre-reset.ts`). While the pane still runs it
   * and the requested config needs no restart, the reset binds it instead of clearing the pane a second time.
   */
  readonly freshSessionRef?: { readonly kind: string; readonly value: string };
}

export function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

/**
 * True when every flag in `requiredArgs` (either a `[flag, value]` pair or a standalone boolean `--flag`
 * such as `--approve-for-me`) is already the active setting in `argv` (handles `--flag value`, `--flag=value`,
 * and standalone boolean flags, stopping at `--`).
 */
export function argvAlreadyHasFlags(
  argv: readonly string[] | null | undefined,
  requiredArgs: readonly string[],
): boolean {
  if (requiredArgs.length === 0) return true;
  if (!argv || argv.length < 2) return false;
  for (let p = 0; p < requiredArgs.length; ) {
    const flag = requiredArgs[p]!;
    if (!flag.startsWith("-")) return false;
    const next = requiredArgs[p + 1];
    const isPair = next !== undefined && !next.startsWith("-");
    if (!isPair) {
      let found = false;
      for (let i = 1; i < argv.length; i++) {
        const token = argv[i]!;
        if (token === "--") break;
        if (token === flag && (i + 1 >= argv.length || argv[i + 1]!.startsWith("-"))) {
          found = true;
          break;
        }
      }
      if (!found) return false;
      p += 1;
      continue;
    }
    const value = next;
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
    p += 2;
  }
  return true;
}

type LaunchArgsFn = (config: ProviderSessionConfig) => string[];

function trimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** What one config field (model or thinking) asks of an in-pane reset. */
interface FieldPlan {
  /** The running process already has what the replacement session asked for (or it asked for nothing). */
  readonly unchanged: boolean;
  /**
   * The replacement asks to go back to the CLI default (a value with no launch flag, e.g. `native-default`)
   * away from an explicit origin value that had one, so a restart must drop the old flag from the reused argv.
   */
  readonly clear: boolean;
}

/**
 * Compare one requested field against the previous session's value from `muxOrigin`.
 *
 * `origin` records the effective model/thinking Paseo knew for the previous session. When it lacks the field,
 * Paseo knew no explicit value (it showed the CLI default, e.g. a bound pane before its transcript reported a
 * model) or the origin predates this field: then only an explicit request that maps to launch flags is checked,
 * against the flags the running process was started with. A request without flags (`native-default`) is the
 * same default Paseo already showed, so it never restarts the agent or strips the user's own launch flags.
 */
function planField(
  requested: string,
  origin: string,
  argsOf: (value: string) => string[],
  leaderArgv: readonly string[] | null | undefined,
): FieldPlan {
  if (!requested) return { unchanged: true, clear: false };
  const requestedArgs = argsOf(requested);
  if (origin) {
    const unchanged = sameStringArray(requestedArgs, argsOf(origin));
    return { unchanged, clear: !unchanged && requestedArgs.length === 0 };
  }
  if (requestedArgs.length === 0) return { unchanged: true, clear: false };
  return { unchanged: argvAlreadyHasFlags(leaderArgv, requestedArgs), clear: false };
}

export interface ResetConfigPlanOptions {
  /**
   * Whether `NATIVE_DEFAULT_MODEL` is a real selectable model in the provider catalog.
   * Defaults to `true`; when `false`, an incoming `native-default` model on `/clear` / `/new`
   * is treated as a carried-over placeholder rather than an explicit reset to CLI default.
   */
  readonly nativeDefaultSelectable?: boolean;
}

function planFields(
  launchArgsFn: LaunchArgsFn,
  config: ProviderSessionConfig,
  origin: ResetOrigin,
  leaderArgv: readonly string[] | null | undefined,
  options?: ResetConfigPlanOptions,
): { model: FieldPlan; thinking: FieldPlan; mode: FieldPlan } {
  const rawRequestedModel = trimmedString(config.model);
  const requestedModel =
    rawRequestedModel === NATIVE_DEFAULT_MODEL && options?.nativeDefaultSelectable === false
      ? ""
      : rawRequestedModel;
  const model = planField(
    requestedModel,
    trimmedString(origin.model),
    (value) =>
      value === NATIVE_DEFAULT_MODEL
        ? []
        : launchArgsFn({ ...config, model: value, thinkingOption: undefined, mode: undefined }),
    leaderArgv,
  );
  const thinking = planField(
    trimmedString(config.thinkingOption),
    trimmedString(origin.thinkingOption),
    (value) => launchArgsFn({ ...config, model: undefined, thinkingOption: value, mode: undefined }),
    leaderArgv,
  );
  const mode = planField(
    trimmedString(config.mode),
    trimmedString(origin.mode),
    (value) => launchArgsFn({ ...config, model: undefined, thinkingOption: undefined, mode: value }),
    leaderArgv,
  );
  return { model, thinking, mode };
}

/**
 * True when `config` does not require changing model, thinking/effort, or permission mode relative
 * to the running session (so Stage 1 in-process `/clear` or `/new` preserves the user's
 * configuration without killing and restarting the agent).
 */
export function isLaunchConfigUnchangedForInProcessReset(
  launchArgsFn: LaunchArgsFn,
  config: ProviderSessionConfig,
  origin: ResetOrigin,
  leaderArgv: readonly string[] | null | undefined,
  options?: ResetConfigPlanOptions,
): boolean {
  const { model, thinking, mode } = planFields(launchArgsFn, config, origin, leaderArgv, options);
  return model.unchanged && thinking.unchanged && mode.unchanged;
}

export interface InPaneResetConfigPlan {
  readonly unchanged: boolean;
  readonly canUseLiveConfigure: boolean;
  readonly configureChanges: { model?: string; thinkingLevel?: string } | null;
  readonly stage2Config: ProviderSessionConfig;
  /**
   * Launch-flag kinds a Stage 2 restart must drop from the reused argv (passed to `stripSessionArgsFromArgv`,
   * which knows each agent's flags) because the replacement explicitly went back to the CLI default.
   */
  readonly clearArgv: { readonly model: boolean; readonly thinking: boolean; readonly mode: boolean };
}

/**
 * Compute Stage 1 config-compatibility, safe live-configure payload (never passing `native-default`),
 * and sanitized Stage 2 launch config for an in-pane reset.
 */
export function planInPaneResetConfig(
  launchArgsFn: LaunchArgsFn,
  config: ProviderSessionConfig,
  origin: ResetOrigin,
  leaderArgv: readonly string[] | null | undefined,
  options?: ResetConfigPlanOptions,
): InPaneResetConfigPlan {
  const requestedModel = trimmedString(config.model);
  const configureModel = requestedModel && requestedModel !== NATIVE_DEFAULT_MODEL ? requestedModel : undefined;
  const configureThinking = trimmedString(config.thinkingOption) || undefined;
  const { model, thinking, mode } = planFields(launchArgsFn, config, origin, leaderArgv, options);
  const configureChanges =
    configureModel !== undefined || configureThinking !== undefined
      ? {
          ...(configureModel !== undefined ? { model: configureModel } : {}),
          ...(configureThinking !== undefined ? { thinkingLevel: configureThinking } : {}),
        }
      : null;
  return {
    unchanged: model.unchanged && thinking.unchanged && mode.unchanged,
    // A live `configure` cannot select "the CLI default" or change permission mode; either needs a restart.
    canUseLiveConfigure: !(requestedModel === NATIVE_DEFAULT_MODEL && !model.unchanged) && mode.unchanged,
    configureChanges,
    stage2Config: requestedModel === NATIVE_DEFAULT_MODEL ? { ...config, model: undefined } : config,
    clearArgv: { model: model.clear, thinking: thinking.clear, mode: mode.clear },
  };
}
