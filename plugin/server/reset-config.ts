import type { ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import type { BackendCapabilities, BackendRequestFn } from "./backend/pane-backend.js";
import type { LiveLocalProcess, ProcessIdentityReadOptions } from "./backend/process-instance.js";
import type { AgentSessionRef, PaneProcessInfo } from "./backend/protocol.js";
import { stripSessionArgsFromArgv } from "./backend/session-ref.js";
import { sameSession } from "./binding.js";
import { isUnrequestableModel, type ResolvedConfigureCapabilities } from "./config-capabilities.js";
import type { HarnessAdapter, HarnessHostContext, HarnessModel } from "./harness/types.js";
import type { ResetResolvedConfig } from "./launch.js";
import type { OriginOwner } from "./origin-owner.js";
import type { EagerFreshProcess } from "./origin-pre-reset.js";

export interface ResetInPaneDeps {
  request: BackendRequestFn;
  /** Backend capabilities for the target pane(s). */
  capabilities?: (paneId?: string) => BackendCapabilities;
  /** Default: `process.kill`. */
  signal?(pid: number, sig: NodeJS.Signals): void;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  makeName?: () => string;
  checkDirectory?: (path: string) => Promise<void>;
  realpath?: (path: string) => Promise<string>;
  /** Override Stage-1 in-process session-switch wait window (default 2500ms). */
  inProcessTimeoutMs?: number;
  /** Override pre-reset idle-settle grace window after Paseo's archive interrupt (default 1500ms). */
  idleSettleMs?: number;
  /** Live local process identity reader (default: `processInstanceId`). */
  readProcessInstanceId?: (pid: number, options?: ProcessIdentityReadOptions) => Promise<string>;
  /** Live local process inspector for confirming a surviving parent shell (default: `readLiveLocalProcess`). */
  inspectLocalProcess?: (pid: number) => Promise<LiveLocalProcess>;
  /** Whether `NATIVE_DEFAULT_MODEL` is a real selectable model in the provider catalog (default `true`). */
  nativeDefaultSelectable?: boolean;
  /** Optional catalog models used to normalize legacy/suffixed origin or config model IDs before planning. */
  catalogModels?: readonly HarnessModel[] | null;
  /** Optional daemon host paths/env forwarded to local adapter helpers during post-reset sync. */
  host?: HarnessHostContext;
  /** Tests: override settle delay between pasting text and verifying screen before Enter. */
  promptSettleMs?: number;
  /** Tests: override timeout when waiting for a post-reset TUI slash configure command to confirm. */
  configureTimeoutMs?: number;
  /** Tests: override poll cadence when waiting for post-reset screen settle or configure confirmation. */
  configurePollMs?: number;
  /** Tests: override settle window waiting for the post-`/new` footer to finish rendering (default 2500ms). */
  postResetSettleMs?: number;
}

export interface ResetOrigin {
  readonly terminalId: string;
  readonly paneId?: string;
  /** Previous Paseo session's effective model, used to detect whether `/clear` / `/new` changed it. */
  readonly model?: string;
  /** Previous Paseo session's effective thinking option, used to detect whether `/clear` / `/new` changed it. */
  readonly thinkingOption?: string;
  /** Previous Paseo session's effective permission mode, used to detect whether `/clear` / `/new` changed it. */
  readonly mode?: string;
  /** What the origin chat owned (`origin-owner.ts`). Without it no running agent in the pane is cleared or stopped. */
  readonly owner?: OriginOwner;
  /**
   * The conversation an eager `/clear` already left in the pane (`origin-pre-reset.ts`). While the pane still runs it
   * and the requested config needs no restart, the reset binds it instead of clearing the pane a second time.
   */
  readonly freshSessionRef?: AgentSessionRef;
  /**
   * Verified fresh local process left by an eager `/clear` Stage 2 restart for a lazy-ref adapter that had no
   * `sessionRef` yet at turn 0; reused only while the exact `(pid, instanceId)` is still running and its pane's
   * activity is unchanged.
   */
  readonly freshProcess?: EagerFreshProcess;
  /** Authoritative post-reset model/thinking observed or confirmed when eager pre-reset created `freshSessionRef`. */
  readonly freshResolvedConfig?: ResetResolvedConfig;
  /** True when eager pre-reset already attempted a post-reset TUI slash configure on `freshSessionRef`. */
  readonly freshConfigureAttempted?: boolean;
  /** The carried-over model the eager pre-reset left out when it started a process, for the chat to be told. */
  readonly freshOmittedModel?: string;
}

/**
 * True when the live occupant in the origin pane is still what an eager `/clear` pre-reset left, so the first message
 * can bind it directly without a second reset: the recorded session ref, or (for a lazy-ref adapter that had none at
 * turn 0) the exact verified process whose pane activity has not changed since, whether or not its ref arrived meanwhile.
 * A missing ref alone proves nothing: some panes never report one.
 */
export function matchesEagerFreshOrigin(params: {
  adapter: Pick<HarnessAdapter, "sessionRefTiming" | "sameSessionRef">;
  origin: Pick<ResetOrigin, "freshSessionRef" | "freshProcess">;
  liveRef: AgentSessionRef | null;
  sessionUnreadable?: boolean;
  pid: number;
  liveInstanceId: string | null;
  liveActivity: string | null;
}): boolean {
  const { adapter, origin, liveRef, sessionUnreadable, pid, liveInstanceId, liveActivity } = params;
  if (origin.freshSessionRef && liveRef && sameSession(adapter, liveRef, origin.freshSessionRef)) {
    return true;
  }
  const freshProc = origin.freshProcess;
  return Boolean(
    freshProc &&
      !(liveRef && sameSession(adapter, liveRef, freshProc.previousRef)) &&
      !sessionUnreadable &&
      adapter.sessionRefTiming === "lazy" &&
      pid === freshProc.pid &&
      liveInstanceId !== null &&
      liveInstanceId === freshProc.instanceId &&
      liveActivity !== null &&
      liveActivity === freshProc.activity,
  );
}

interface ResetInputs {
  config: ProviderSessionConfig;
  origin: ResetOrigin;
  /** The model the draft carried over and no process may be started with. */
  omittedModel?: string;
}

/**
 * A model that only came over from the old chat and cannot be asked for is taken out of both sides: the restart then
 * names no model, so the old process's own `--model` flag stays, and no post-reset sync asks for it. A different model
 * picked in the draft is left as it is.
 */
function withoutCarriedModel(
  adapter: HarnessAdapter,
  inputs: ResetInputs,
  catalogModels: readonly HarnessModel[] | null | undefined,
): ResetInputs {
  const model = trimmedString(inputs.origin.model);
  const requested = trimmedString(inputs.config.model);
  if ((requested && requested !== model) || !isUnrequestableModel(adapter, model, catalogModels)) return inputs;
  const { model: _requested, ...config } = inputs.config;
  const { model: _carried, ...origin } = inputs.origin;
  return { config, origin, ...(requested ? { omittedModel: model } : {}) };
}

/**
 * Normalize incoming reset config and origin through `adapter.normalizeModelConfig` when supported, and drop a
 * carried-over model that cannot be asked for. The eager pre-reset and the send path both pass through here.
 */
export function normalizeResetInputs(
  adapter: HarnessAdapter,
  config: ProviderSessionConfig,
  origin: ResetOrigin,
  catalogModels?: readonly HarnessModel[] | null,
): ResetInputs {
  if (typeof adapter.normalizeModelConfig !== "function") {
    return withoutCarriedModel(adapter, { config, origin }, catalogModels);
  }
  const normalizedOrigin = adapter.normalizeModelConfig(
    { model: origin.model, thinkingOption: origin.thinkingOption },
    catalogModels,
  );
  const nextOrigin: ResetOrigin = {
    terminalId: origin.terminalId,
    ...(origin.paneId ? { paneId: origin.paneId } : {}),
    ...(normalizedOrigin.model ? { model: normalizedOrigin.model } : {}),
    ...(normalizedOrigin.thinkingOption ? { thinkingOption: normalizedOrigin.thinkingOption } : {}),
    ...(origin.mode ? { mode: origin.mode } : {}),
    ...(origin.owner ? { owner: origin.owner } : {}),
    ...(origin.freshSessionRef ? { freshSessionRef: origin.freshSessionRef } : {}),
    ...(origin.freshProcess ? { freshProcess: origin.freshProcess } : {}),
    ...(origin.freshResolvedConfig ? { freshResolvedConfig: origin.freshResolvedConfig } : {}),
    ...(origin.freshConfigureAttempted ? { freshConfigureAttempted: origin.freshConfigureAttempted } : {}),
  };
  const rawConfigModel = typeof config.model === "string" ? config.model.trim() : "";
  const isNativeDefault = rawConfigModel === NATIVE_DEFAULT_MODEL;
  const normalizedConfig = adapter.normalizeModelConfig(
    { model: isNativeDefault ? undefined : config.model, thinkingOption: config.thinkingOption },
    catalogModels,
  );
  const nextConfig: ProviderSessionConfig = {
    ...config,
    ...(isNativeDefault
      ? { model: NATIVE_DEFAULT_MODEL }
      : normalizedConfig.model !== undefined
        ? { model: normalizedConfig.model }
        : {}),
    ...(normalizedConfig.thinkingOption !== undefined
      ? { thinkingOption: normalizedConfig.thinkingOption }
      : {}),
  };
  return withoutCarriedModel(adapter, { config: nextConfig, origin: nextOrigin }, catalogModels);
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
  /**
   * Optional catalog models so an auto-populated catalog default thinking option (e.g. Paseo 0.22+
   * resolving `defaultThinkingOptionId` for the carried-over model) is not mistaken for a user-initiated
   * thinking change when the origin session reported no explicit thinking level and `leaderArgv` has none.
   *
   * Trade-off: Paseo's `session.open` config does not distinguish an auto-populated catalog default from a
   * manual click of that same default value. If a pane's local environment overrode the CLI's default
   * thinking away from the daemon's catalog default without passing a CLI flag, selecting that catalog
   * default explicitly will stay in-place; any non-default choice, explicit `origin.thinkingOption`, or
   * explicit thinking flag in `leaderArgv` still triggers a restart.
   */
  readonly catalogModels?: readonly HarnessModel[] | null;
  /** Launch agent kind (from `adapter.launch.kind`), used with `stripSessionArgsFromArgv` to inspect `leaderArgv`. */
  readonly agentKind?: string;
}

function matchesCatalogDefaultThinking(
  catalogModels: readonly HarnessModel[] | null | undefined,
  effectiveModel: string,
  requestedThinking: string,
): boolean {
  if (!catalogModels?.length || !effectiveModel || !requestedThinking) return false;
  const entry = catalogModels.find((candidate) => candidate.id === effectiveModel);
  const defaultThinking = entry?.defaultThinkingLevel?.trim().toLowerCase();
  return Boolean(defaultThinking && defaultThinking === requestedThinking.toLowerCase());
}

function leaderArgvHasExplicitThinkingFlag(
  agentKind: string | undefined,
  leaderArgv: readonly string[] | null | undefined,
): boolean {
  // Fail closed when argv or agent kind is unavailable: unknown argv never proves no thinking flag was set.
  if (!agentKind || !leaderArgv || leaderArgv.length === 0) return true;
  const preserved = stripSessionArgsFromArgv(agentKind, leaderArgv, [], {});
  const withoutThinking = stripSessionArgsFromArgv(agentKind, leaderArgv, [], { thinking: true });
  return !sameStringArray(preserved, withoutThinking);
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
  const rawRequestedThinking = trimmedString(config.thinkingOption);
  const rawOriginThinking = trimmedString(origin.thinkingOption);
  let thinking = planField(
    rawRequestedThinking,
    rawOriginThinking,
    (value) => launchArgsFn({ ...config, model: undefined, thinkingOption: value, mode: undefined }),
    leaderArgv,
  );
  if (!thinking.unchanged && !rawOriginThinking && model.unchanged && rawRequestedThinking) {
    const effectiveModel = requestedModel || trimmedString(origin.model);
    if (
      matchesCatalogDefaultThinking(options?.catalogModels, effectiveModel, rawRequestedThinking) &&
      !leaderArgvHasExplicitThinkingFlag(options?.agentKind, leaderArgv)
    ) {
      thinking = { unchanged: true, clear: false };
    }
  }
  const mode = planField(
    trimmedString(config.mode),
    trimmedString(origin.mode),
    (value) => launchArgsFn({ ...config, model: undefined, thinkingOption: undefined, mode: value }),
    leaderArgv,
  );
  return { model, thinking, mode };
}

export interface InPaneResetConfigPlan {
  readonly unchanged: boolean;
  /** Per-field unchanged flags so Stage 1 callers can tell whether only model vs thinking/mode changed. */
  readonly fieldUnchanged: { readonly model: boolean; readonly thinking: boolean; readonly mode: boolean };
  readonly canUseLiveConfigure: boolean;
  readonly configureChanges: { model?: string; thinkingLevel?: string } | null;
  /**
   * Full desired `{ model?, thinkingLevel? }` selection to restore after an in-process reset
   * (preserving `origin` when the replacement config omits a field or carries a non-selectable
   * `native-default` placeholder; never includes `native-default`).
   */
  readonly syncChanges: { model?: string; thinkingLevel?: string } | null;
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
  const rawOriginModel = trimmedString(origin.model);
  const originModel = rawOriginModel && rawOriginModel !== NATIVE_DEFAULT_MODEL ? rawOriginModel : undefined;
  const originThinking = trimmedString(origin.thinkingOption) || undefined;
  const keepingOriginModel =
    !requestedModel || (requestedModel === NATIVE_DEFAULT_MODEL && options?.nativeDefaultSelectable === false);
  const syncModel = configureModel ?? (keepingOriginModel ? originModel : undefined);
  const syncThinking = configureThinking ?? (model.unchanged ? originThinking : undefined);
  const syncChanges =
    syncModel !== undefined || syncThinking !== undefined
      ? {
          ...(syncModel !== undefined ? { model: syncModel } : {}),
          ...(syncThinking !== undefined ? { thinkingLevel: syncThinking } : {}),
        }
      : null;
  return {
    unchanged: model.unchanged && thinking.unchanged && mode.unchanged,
    fieldUnchanged: { model: model.unchanged, thinking: thinking.unchanged, mode: mode.unchanged },
    // A live `configure` cannot select "the CLI default" or change permission mode; either needs a restart.
    canUseLiveConfigure: !(requestedModel === NATIVE_DEFAULT_MODEL && !model.unchanged) && mode.unchanged,
    configureChanges,
    syncChanges,
    stage2Config: requestedModel === NATIVE_DEFAULT_MODEL ? { ...config, model: undefined } : config,
    clearArgv: { model: model.clear, thinking: thinking.clear, mode: mode.clear },
  };
}

/**
 * True when a changed draft config (`!plan.unchanged`) can stay in Stage 1 on a `tui-slash` adapter
 * instead of restarting the process. Requires guarded writes, a concrete non-`native-default` model
 * verified in the current catalog, unchanged permission mode, and no non-default thinking request
 * that a model-only slash command cannot satisfy.
 */
export function canStage1TuiSlashConfigure(params: {
  plan: InPaneResetConfigPlan;
  caps: ResolvedConfigureCapabilities;
  paneCaps?: BackendCapabilities;
  catalogModels?: readonly HarnessModel[] | null;
  requestedThinking?: string;
}): boolean {
  const { plan, caps, paneCaps, catalogModels } = params;
  if (caps.transport !== "tui-slash" || !caps.model || !plan.canUseLiveConfigure) return false;
  if (!paneCaps || paneCaps.guardedWrite === "none") return false;
  const targetModel = plan.syncChanges?.model;
  if (!targetModel || targetModel === NATIVE_DEFAULT_MODEL) return false;
  if (!catalogModels?.length) return false;
  const catalogEntry = catalogModels.find((candidate) => candidate.id === targetModel);
  if (!catalogEntry) return false;
  const requestedThinking = trimmedString(params.requestedThinking).toLowerCase();
  if (!caps.thinking && plan.fieldUnchanged.model && !plan.fieldUnchanged.thinking) return false;
  if (!caps.thinking && requestedThinking) {
    const defaultThinking = catalogEntry.defaultThinkingLevel?.trim().toLowerCase();
    if (!defaultThinking || defaultThinking !== requestedThinking) return false;
  }
  return true;
}

/** Narrow `changes` to fields supported by a `companion` configure transport (never emits unsupported fields). */
export function filterCompanionSyncChanges(
  changes: { model?: string; thinkingLevel?: string } | null,
  caps: ResolvedConfigureCapabilities,
): { model?: string; thinkingLevel?: string } | null {
  if (!changes || caps.transport !== "companion") return null;
  const model = caps.model && changes.model && changes.model !== NATIVE_DEFAULT_MODEL ? changes.model : undefined;
  const thinkingLevel = caps.thinking && changes.thinkingLevel ? changes.thinkingLevel : undefined;
  if (model === undefined && thinkingLevel === undefined) return null;
  return {
    ...(model !== undefined ? { model } : {}),
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
  };
}

/**
 * Best-effort companion config sync when directly binding a `freshSessionRef` left by an eager `/clear`.
 * If the background pre-reset skipped or failed live configure (or the companion reports a drifted
 * model/thinking level), re-apply the desired selection over the companion socket without writing to
 * the terminal. No-op for non-companion adapters or degraded `backend:` instances.
 */
export async function syncCompanionOnFreshBind(params: {
  adapter: HarnessAdapter;
  caps: ResolvedConfigureCapabilities;
  changes: { model?: string; thinkingLevel?: string } | null;
  pid: number;
  ref: AgentSessionRef;
  pane: { paneId: string; terminalId: string; process: PaneProcessInfo };
  paneCaps?: BackendCapabilities;
  signal: AbortSignal;
}): Promise<void> {
  const { adapter, caps, pid, ref, pane, paneCaps, signal } = params;
  const syncChanges = filterCompanionSyncChanges(params.changes, caps);
  if (!syncChanges || typeof adapter.configure !== "function") return;
  const inspected = await adapter
    .inspectInput({ pid, ref, pane, ...(paneCaps ? { capabilities: paneCaps } : {}) }, signal)
    .catch(() => null);
  if (signal.aborted || !inspected || inspected.pid !== pid || inspected.instanceId.startsWith("backend:")) {
    return;
  }
  const target = { pid, ref, instanceId: inspected.instanceId };
  let toApply: { model?: string; thinkingLevel?: string } = syncChanges;
  if (typeof adapter.readConfig === "function") {
    const live = await adapter.readConfig(target, signal).catch(() => null);
    if (signal.aborted) return;
    if (live) {
      const needModel = syncChanges.model !== undefined && live.model !== syncChanges.model;
      const needThinking = syncChanges.thinkingLevel !== undefined && live.thinkingLevel !== syncChanges.thinkingLevel;
      if (!needModel && !needThinking) return;
      // When switching model, include desired thinkingLevel too in case switching models resets/clamps it.
      toApply = needModel ? syncChanges : { thinkingLevel: syncChanges.thinkingLevel! };
    }
  }
  await adapter.configure(target, toApply, signal).catch(() => undefined);
}
