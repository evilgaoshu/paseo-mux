import { NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import { remoteHostOf } from "../shared/remote.js";
import type { BackendCapabilities, BackendRequestFn } from "./backend/pane-backend.js";
import type { ProcessIdentityReadOptions } from "./backend/process-instance.js";
import {
  PaneReadResultSchema,
  type AgentInfo,
  type AgentSessionRef,
  type PaneProcessInfo,
} from "./backend/protocol.js";
import { stripAnsi } from "./backend/shell-quote.js";
import { sameRef, sessionRefOf } from "./binding.js";
import { readIdleScreenConfig, type ResolvedConfigureCapabilities } from "./config-capabilities.js";
import { hasApprovalDialogOnScreen } from "./harness/tui-approval-dialog.js";
import type {
  ConfigureContext,
  ConfigureResult,
  HarnessAdapter,
  HarnessHostContext,
  HarnessModel,
  PromptDeliveryContext,
} from "./harness/types.js";
import type { ResetResolvedConfig } from "./launch.js";
import {
  canStage1TuiSlashConfigure,
  filterCompanionSyncChanges,
  type InPaneResetConfigPlan,
} from "./reset-config.js";

const DEFAULT_POST_RESET_SETTLE_MS = 2_500;
const DEFAULT_POLL_MS = 150;
const FAST_CATALOG_TIMEOUT_MS = 500;
const SCREEN_READ_TIMEOUT_MS = 1_000;
/** Consecutive unchanged polls before concluding a settled screen genuinely lacks a parseable footer. */
const UNKNOWN_STABLE_TICKS = 3;

export interface PostResetTuiSyncParams {
  readonly adapter: HarnessAdapter;
  readonly caps: ResolvedConfigureCapabilities;
  readonly plan: InPaneResetConfigPlan;
  readonly kind: string;
  readonly pid: number;
  readonly initialInstanceId: string | null;
  readonly ref: AgentSessionRef;
  readonly inspectedInstanceId: string;
  readonly paneId: string;
  readonly terminalId: string;
  readonly cwd: string;
  readonly paneCaps?: BackendCapabilities;
  readonly request: BackendRequestFn;
  readonly capabilities?: (paneId?: string) => BackendCapabilities;
  readonly listTargetedAgents: () => Promise<AgentInfo[]>;
  readonly foreground: () => Promise<PaneProcessInfo>;
  readonly readProcessInstanceId: (pid: number, options?: ProcessIdentityReadOptions) => Promise<string>;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly signal: AbortSignal;
  readonly catalogModels?: readonly HarnessModel[] | null;
  readonly host?: HarnessHostContext;
  readonly promptSettleMs?: number;
  readonly configureTimeoutMs?: number;
  readonly configurePollMs?: number;
  readonly postResetSettleMs?: number;
}

export interface PostResetTuiSyncResult {
  readonly resolvedConfig?: ResetResolvedConfig;
  readonly configureAttempted?: boolean;
}

export interface Stage1PostResetSyncDeps {
  readonly request: BackendRequestFn;
  readonly capabilities?: (paneId?: string) => BackendCapabilities;
  readonly catalogModels?: readonly HarnessModel[] | null;
  readonly host?: HarnessHostContext;
  readonly promptSettleMs?: number;
  readonly configureTimeoutMs?: number;
  readonly configurePollMs?: number;
  readonly postResetSettleMs?: number;
}

/**
 * Decide BEFORE writing Stage 1 `/new` whether a changed draft config can be satisfied by a
 * post-`/new` TUI slash command. When `catalogModels` is missing/empty, performs at most one
 * bounded local catalog read (skipping `"on_demand"` adapters and failing closed when unreadable
 * or missing the target model) so Stage 1 can reuse the resolved catalog without a second read.
 */
export async function resolveStage1TuiSlashConfigure(params: {
  adapter: HarnessAdapter;
  plan: InPaneResetConfigPlan;
  caps: ResolvedConfigureCapabilities;
  paneCaps?: BackendCapabilities;
  catalogModels?: readonly HarnessModel[] | null;
  requestedThinking?: string;
  cwd: string;
  host?: HarnessHostContext;
  signal: AbortSignal;
}): Promise<{ allowed: boolean; catalogModels?: readonly HarnessModel[] | null }> {
  const { adapter, plan, caps, paneCaps, requestedThinking, cwd, host, signal } = params;
  if (caps.transport !== "tui-slash" || caps.syncAfterReset === false || !caps.model || !plan.canUseLiveConfigure) return { allowed: false };
  if (!paneCaps || paneCaps.guardedWrite === "none") return { allowed: false };
  const targetModel = plan.syncChanges?.model;
  if (!targetModel || targetModel === NATIVE_DEFAULT_MODEL) return { allowed: false };
  if (!caps.thinking && plan.fieldUnchanged.model && !plan.fieldUnchanged.thinking) return { allowed: false };

  let models = params.catalogModels;
  if (!models?.length) {
    models = await resolveCatalogModels(adapter, models, cwd, host, signal);
    if (signal.aborted) return { allowed: false };
  }
  const allowed = canStage1TuiSlashConfigure({
    plan,
    caps,
    paneCaps,
    catalogModels: models,
    ...(requestedThinking !== undefined ? { requestedThinking } : {}),
  });
  return { allowed, catalogModels: models };
}

/** Dispatch post-`/new` config sync after Stage 1 confirms a fresh session ref (companion or guarded TUI slash). */
export async function syncAfterStage1Reset(params: {
  adapter: HarnessAdapter;
  caps: ResolvedConfigureCapabilities;
  plan: InPaneResetConfigPlan;
  kind: string;
  pid: number;
  initialInstanceId: string | null;
  ref: AgentSessionRef;
  inspectedInstanceId: string;
  paneId: string;
  terminalId: string;
  cwd: string;
  paneCaps?: BackendCapabilities;
  deps: Stage1PostResetSyncDeps;
  listTargetedAgents: () => Promise<AgentInfo[]>;
  foreground: () => Promise<PaneProcessInfo>;
  readProcessInstanceId: (pid: number, options?: ProcessIdentityReadOptions) => Promise<string>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  signal: AbortSignal;
}): Promise<PostResetTuiSyncResult> {
  const { adapter, caps, plan, pid, ref, inspectedInstanceId, signal } = params;
  // Best-effort live model/thinking sync on a companion-configurable adapter: in-process `/new` can revert
  // a runtime-switched model/thinking level to CLI defaults, so sync even when `unchanged` is true.
  const companionChanges = filterCompanionSyncChanges(plan.syncChanges, caps);
  if (companionChanges && !inspectedInstanceId.startsWith("backend:") && typeof adapter.configure === "function") {
    await adapter.configure({ pid, ref, instanceId: inspectedInstanceId }, companionChanges, signal).catch(() => undefined);
    return {};
  }
  if (caps.transport !== "tui-slash" || caps.syncAfterReset === false || !caps.model) return {};
  return syncTuiSlashAfterReset({
    adapter,
    caps,
    plan,
    kind: params.kind,
    pid,
    initialInstanceId: params.initialInstanceId,
    ref,
    inspectedInstanceId,
    paneId: params.paneId,
    terminalId: params.terminalId,
    cwd: params.cwd,
    ...(params.paneCaps ? { paneCaps: params.paneCaps } : {}),
    request: params.deps.request,
    ...(params.deps.capabilities ? { capabilities: params.deps.capabilities } : {}),
    listTargetedAgents: params.listTargetedAgents,
    foreground: params.foreground,
    readProcessInstanceId: params.readProcessInstanceId,
    now: params.now,
    sleep: params.sleep,
    signal,
    catalogModels: params.deps.catalogModels,
    ...(params.deps.host ? { host: params.deps.host } : {}),
    ...(params.deps.promptSettleMs !== undefined ? { promptSettleMs: params.deps.promptSettleMs } : {}),
    ...(params.deps.configureTimeoutMs !== undefined ? { configureTimeoutMs: params.deps.configureTimeoutMs } : {}),
    ...(params.deps.configurePollMs !== undefined ? { configurePollMs: params.deps.configurePollMs } : {}),
    ...(params.deps.postResetSettleMs !== undefined ? { postResetSettleMs: params.deps.postResetSettleMs } : {}),
  });
}

function toResolvedConfig(
  observed: { model?: string; thinkingLevel?: string | null } | null | undefined,
): ResetResolvedConfig {
  if (!observed?.model) {
    return { model: null, thinkingOption: null };
  }
  return {
    model: observed.model,
    thinkingOption: observed.thinkingLevel ?? null,
  };
}

async function resolveCatalogModels(
  adapter: HarnessAdapter,
  provided: readonly HarnessModel[] | null | undefined,
  cwd: string,
  host: HarnessHostContext | undefined,
  signal: AbortSignal,
): Promise<readonly HarnessModel[] | null> {
  if (provided && provided.length > 0) return provided;
  if (typeof adapter.readCatalog !== "function" || adapter.catalogRefresh === "on_demand" || signal.aborted) {
    return null;
  }
  const ac = new AbortController();
  const onParentAbort = () => ac.abort();
  signal.addEventListener("abort", onParentAbort, { once: true });
  let timer: NodeJS.Timeout | undefined;
  try {
    const catalog = await Promise.race([
      Promise.resolve()
        .then(() => adapter.readCatalog!({ cwd, ...(host ? { host } : {}), signal: ac.signal }))
        .catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          ac.abort();
          resolve(null);
        }, FAST_CATALOG_TIMEOUT_MS);
      }),
    ]);
    return catalog && catalog.models.length > 0 ? catalog.models : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onParentAbort);
  }
}

async function readVisibleRawScreen(
  request: BackendRequestFn,
  paneId: string,
  signal: AbortSignal,
): Promise<string | null> {
  if (signal.aborted) return null;
  try {
    const readSignal = AbortSignal.any([signal, AbortSignal.timeout(SCREEN_READ_TIMEOUT_MS)]);
    const raw = await request("pane.read", { pane_id: paneId, source: "visible", strip_ansi: false }, { signal: readSignal });
    if (signal.aborted) return null;
    const parsed = PaneReadResultSchema.safeParse(raw);
    return parsed.success ? parsed.data.read.text : null;
  } catch {
    return null;
  }
}

async function waitForSettledScreenConfig(
  params: PostResetTuiSyncParams,
  models: readonly HarnessModel[],
): Promise<{ model?: string; thinkingLevel?: string | null } | null> {
  const { adapter, paneId, request, now, sleep, signal } = params;
  const settleTimeoutMs = Math.max(0, params.postResetSettleMs ?? DEFAULT_POST_RESET_SETTLE_MS);
  const pollMs = Math.max(10, params.configurePollMs ?? DEFAULT_POLL_MS);
  const deadline = now() + settleTimeoutMs;
  const maxPolls = Math.ceil(settleTimeoutMs / pollMs) + 2;

  let lastStableScreen: string | null = null;
  let unknownStableTicks = 0;
  let latestObserved: { model?: string; thinkingLevel?: string | null } | null = null;

  for (let poll = 0; poll < maxPolls; poll++) {
    if (signal.aborted) return null;
    const raw = await readVisibleRawScreen(request, paneId, signal);
    if (signal.aborted) return null;

    if (raw !== null) {
      const stripped = stripAnsi(raw);
      const blocked =
        Boolean(adapter.detectTerminalPanelMarker?.(stripped)) || hasApprovalDialogOnScreen(stripped);
      if (blocked) {
        lastStableScreen = null;
        unknownStableTicks = 0;
        latestObserved = null;
      } else {
        const normalized = stripped.replace(/\r\n?/g, "\n");
        const observed = adapter.parseScreenConfig?.(stripped, models) ?? null;
        if (observed?.model) {
          latestObserved = observed;
          if (normalized === lastStableScreen) {
            return observed;
          }
          lastStableScreen = normalized;
          unknownStableTicks = 0;
        } else {
          latestObserved = null;
          if (normalized === lastStableScreen) {
            unknownStableTicks += 1;
            if (unknownStableTicks >= UNKNOWN_STABLE_TICKS) {
              return null;
            }
          } else {
            lastStableScreen = normalized;
            unknownStableTicks = 0;
          }
        }
      }
    } else {
      lastStableScreen = null;
      unknownStableTicks = 0;
    }

    const remaining = deadline - now();
    if (remaining <= 0 || poll + 1 >= maxPolls) break;
    await sleep(Math.min(pollMs, remaining));
  }

  return latestObserved;
}

/**
 * Re-verify live agent, uncached foreground PID, fresh local `processInstanceId`, and input readiness
 * right before sending a guarded post-reset slash configure command.
 */
async function verifyLiveBeforeConfigure(
  params: PostResetTuiSyncParams,
): Promise<PaneProcessInfo | null> {
  const { adapter, kind, pid, initialInstanceId, ref, paneId, terminalId, signal } = params;
  if (signal.aborted || initialInstanceId === null) return null;

  const agents = await params.listTargetedAgents().catch(() => []);
  if (signal.aborted) return null;
  const liveAgent = agents.find((candidate) => candidate.terminal_id === terminalId);
  const liveRef = liveAgent ? sessionRefOf(liveAgent) : null;
  if (
    !liveAgent ||
    liveAgent.agent !== kind ||
    liveAgent.pane_id !== paneId ||
    !liveAgent.interactive_ready ||
    (liveAgent.agent_status !== "idle" && liveAgent.agent_status !== "done") ||
    !liveRef ||
    !sameRef(liveRef, ref)
  ) {
    return null;
  }

  const liveProc = await params.foreground().catch(() => null);
  if (
    signal.aborted ||
    !liveProc ||
    liveProc.foreground_unknown ||
    liveProc.pane_id !== paneId ||
    liveProc.foreground_process_group_id !== pid ||
    !adapter.isOccupant(liveProc)
  ) {
    return null;
  }

  const liveInstanceId = await params.readProcessInstanceId(pid, { fresh: true }).catch(() => null);
  if (signal.aborted || liveInstanceId !== initialInstanceId) return null;

  const checkInput =
    adapter.checkResetInput?.bind(adapter) ??
    (adapter.checkPromptInput
      ? (t: Parameters<NonNullable<HarnessAdapter["checkPromptInput"]>>[0], c: PromptDeliveryContext) =>
          adapter.checkPromptInput!(t, adapter.inProcessResetCommand ?? "/clear", c)
      : null);
  if (checkInput) {
    const promptCtx: PromptDeliveryContext = {
      delivery: "auto",
      ...(params.capabilities ? { capabilities: params.capabilities } : {}),
      signal,
      request: params.request,
    };
    const rejection = await checkInput(
      {
        pid,
        ref,
        instanceId: params.inspectedInstanceId,
        paneId,
        terminalId,
        agentKind: kind,
        pane: { paneId, terminalId, process: liveProc },
      },
      promptCtx,
    ).catch(() => ({ type: "rejected" as const, message: "pre-configure input check failed" }));
    if (signal.aborted || rejection) return null;
  }

  return liveProc;
}

/**
 * Post-reset model sync for `tui-slash` adapters after Stage 1 in-process reset confirms a new session ref.
 *
 * - Never sends a command unless the pane is local, supports guarded writes, and the target model is a
 *   concrete non-`native-default` ID that differs from the post-reset screen's actual model (or was
 *   explicitly changed in the draft).
 * - Re-verifies live agent state, uncached PID, fresh `processInstanceId`, and input readiness before writing.
 * - Never resends, never sends extra keys, and never throws/triggers a Stage 2 restart after `/new` already ran;
 *   always reports authoritative actual model/thinking so Paseo never displays a stale requested config.
 */
export async function syncTuiSlashAfterReset(
  params: PostResetTuiSyncParams,
): Promise<PostResetTuiSyncResult> {
  const { adapter, caps, plan, paneId, terminalId, paneCaps, signal } = params;
  if (caps.transport !== "tui-slash" || !caps.model || typeof adapter.configure !== "function") {
    return {};
  }
  if (remoteHostOf(paneId) !== null || remoteHostOf(terminalId) !== null) {
    return {};
  }
  if (!paneCaps || paneCaps.guardedWrite === "none") {
    return {};
  }
  const targetModel = plan.syncChanges?.model;
  if (!targetModel || targetModel === NATIVE_DEFAULT_MODEL) {
    return {};
  }

  const models = await resolveCatalogModels(adapter, params.catalogModels, params.cwd, params.host, signal);
  if (signal.aborted) return {};
  if (!models || models.length === 0) {
    return plan.unchanged ? {} : { resolvedConfig: { model: null, thinkingOption: null } };
  }

  const actual = await waitForSettledScreenConfig(params, models);
  if (signal.aborted) return {};

  // Terminal already runs the requested model: skip `/model` with zero extra writes, while returning
  // authoritative screen config so any effort revert on `/new` is surfaced truthfully.
  if (actual?.model === targetModel) {
    return { resolvedConfig: toResolvedConfig(actual), configureAttempted: false };
  }

  // Actual model could not be determined after `/new` (e.g. hidden-model footer or unreadable screen):
  // for an unchanged `/clear`, fail closed without writing so we never clobber effort or type blindly.
  if (!actual?.model && plan.unchanged) {
    return { configureAttempted: false };
  }

  const liveProc = await verifyLiveBeforeConfigure(params);
  if (signal.aborted) return {};
  if (!liveProc) {
    return { resolvedConfig: toResolvedConfig(actual), configureAttempted: true };
  }

  const catalogModelIds = models.map((entry) => entry.id).filter((id) => id !== NATIVE_DEFAULT_MODEL);
  const configureCtx: ConfigureContext = {
    paneId,
    terminalId,
    agentKind: params.kind,
    pane: { paneId, terminalId, process: liveProc },
    request: params.request,
    ...(params.capabilities ? { capabilities: params.capabilities } : {}),
    models,
    catalogModelIds,
    currentSelection: {
      model: actual?.model ?? null,
      thinkingLevel: actual?.thinkingLevel ?? null,
    },
    snapshot: null,
    readTranscript: async () => null,
    ...(params.host ? { host: params.host } : {}),
    cwd: params.cwd,
    ...(params.promptSettleMs !== undefined ? { promptSettleMs: params.promptSettleMs } : {}),
    ...(params.configureTimeoutMs !== undefined ? { configureTimeoutMs: params.configureTimeoutMs } : {}),
    ...(params.configurePollMs !== undefined ? { configurePollMs: params.configurePollMs } : {}),
    now: params.now,
  };

  let result: ConfigureResult;
  try {
    result = await adapter.configure(
      { pid: params.pid, ref: params.ref, instanceId: params.inspectedInstanceId },
      { model: targetModel },
      signal,
      configureCtx,
    );
  } catch {
    result = { type: "uncertain", message: "Post-reset model sync failed" };
  }
  if (signal.aborted) return {};

  if (result.type === "configured") {
    return {
      resolvedConfig: {
        model: result.config.model ?? null,
        thinkingOption: result.config.thinkingLevel ?? null,
      },
      configureAttempted: true,
    };
  }
  if (result.type === "rejected") {
    return {
      resolvedConfig: toResolvedConfig(actual),
      configureAttempted: true,
    };
  }

  // Uncertain (timeout, written_not_submitted, CLI error, panel opened): never resend, never send keys.
  // Re-read visible screen once read-only to surface whatever model/effort the terminal actually shows.
  const postActual = await readIdleScreenConfig({
    adapter,
    paneId,
    request: params.request,
    signal,
    models,
  });
  return {
    resolvedConfig: toResolvedConfig(postActual),
    configureAttempted: true,
  };
}
