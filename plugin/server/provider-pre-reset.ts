import type { AgentSessionRef } from "./backend/protocol.js";
import { sameSession } from "./binding.js";
import type { PinnedSessionDeps, ProviderOpenContext, SessionOpenInput } from "./provider-open.js";
import {
  buildResetInPane,
  resolveEligibleOrigin,
  resolveNativeDefaultSelectable,
  type ParsedOrigin,
} from "./provider-origin.js";
import {
  archivedRecently,
  liveSessionRef,
  PRE_RESET_TIMEOUT_MS,
  settleFreshPane,
  waitForFreshRef,
  type PreResetOutcome,
  type PreResetStore,
} from "./origin-pre-reset.js";

const NOT_ARCHIVED = Symbol("not-archived");

interface PendingPreResetInput {
  input: SessionOpenInput;
  origin: ParsedOrigin;
}

/**
 * Latest draft probe payload for pre-resets still waiting on `archivedRecently` (before reset starts).
 * A pre-`/clear` controls probe or early unhydrated draft probe can reserve `store` before `/clear`
 * archives the origin chat; updating `latest` lets the confirmed reset use the hydrated draft config/origin.
 *
 * Residual window: once `archivedRecently` confirms the archive, `pending` is removed and frozen so a
 * late probe arriving while reset is already in flight cannot mutate it or start a second reset.
 */
const pendingInputsByStore = new WeakMap<PreResetStore, Map<string, PendingPreResetInput>>();

function pendingInputsFor(store: PreResetStore): Map<string, PendingPreResetInput> {
  let map = pendingInputsByStore.get(store);
  if (!map) {
    map = new Map();
    pendingInputsByStore.set(store, map);
  }
  return map;
}

/**
 * Start the eager `/clear` reset for a draft probe that carries `muxOrigin` (see `origin-pre-reset.ts`). Runs in the
 * background so the probe answers at once; the replacement chat's first message waits for it. Every check of the send
 * path applies unchanged (`resolveEligibleOrigin`, then `resetAgentInPane` with its foreground, draft and dialog guards),
 * plus a recent archive of the origin chat.
 */
export function startOriginPreReset(
  ctx: ProviderOpenContext,
  input: SessionOpenInput,
  origin: ParsedOrigin,
  hasWorkspaceOption: boolean,
): void {
  const store = ctx.preResets;
  const getPaseo = ctx.hooks.getPaseo;
  if (!store || !getPaseo || !ctx.adapter.launch || ctx.isClosed() || hasWorkspaceOption) return;
  if (ctx.consumedOrigins.has(origin.agentId)) return;
  const pendingMap = pendingInputsFor(store);
  if (store.has(origin.agentId)) {
    const pending = pendingMap.get(origin.agentId);
    if (pending) {
      pending.input = input;
      pending.origin = origin;
    }
    return;
  }
  let settle!: (outcome: PreResetOutcome | null) => void;
  const outcomePromise = new Promise<PreResetOutcome | null>((resolve) => {
    settle = resolve;
  });
  const entry = {
    result: outcomePromise.then((outcome) => outcome?.ref ?? null),
    outcome: outcomePromise,
  };
  if (!store.start(origin.agentId, entry)) return;
  const pending: PendingPreResetInput = { input, origin };
  pendingMap.set(origin.agentId, pending);
  void runPreReset(ctx, pending, pendingMap, getPaseo).then(
    (outcome) => {
      if (pendingMap.get(origin.agentId) === pending) pendingMap.delete(origin.agentId);
      // No recent archive yet (a probe before `/clear`, or a restored draft): let a later probe try again.
      if (outcome === NOT_ARCHIVED) store.release(origin.agentId, entry);
      settle(outcome === NOT_ARCHIVED ? null : outcome);
    },
    () => {
      if (pendingMap.get(origin.agentId) === pending) pendingMap.delete(origin.agentId);
      settle(null);
    },
  );
}

async function runPreReset(
  ctx: ProviderOpenContext,
  pending: PendingPreResetInput,
  pendingMap: Map<string, PendingPreResetInput>,
  getPaseo: NonNullable<ProviderOpenContext["hooks"]["getPaseo"]>,
): Promise<PreResetOutcome | null | typeof NOT_ARCHIVED> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PRE_RESET_TIMEOUT_MS);
  const signal = controller.signal;
  let deps: PinnedSessionDeps | undefined;
  try {
    if (!(await archivedRecently(getPaseo(), pending.origin.agentId, signal))) return NOT_ARCHIVED;
    // Freeze the latest hydrated probe payload once archive is confirmed and before any reset work begins.
    if (pendingMap.get(pending.origin.agentId) === pending) pendingMap.delete(pending.origin.agentId);
    const { input, origin } = pending;
    if (ctx.isClosed() || signal.aborted) return null;
    deps = await ctx.sessionDeps();
    let nativeDefaultSelectable = true;
    const resetInPane = buildResetInPane(ctx.adapter, deps, ctx.hooks, {
      getNativeDefaultSelectable: () => nativeDefaultSelectable,
      modelCache: ctx.modelCache,
    });
    if (!resetInPane) return null;
    const eligible = await resolveEligibleOrigin({
      adapter: ctx.adapter,
      resolver: ctx.resolver,
      deps,
      inputConfig: input.config,
      hasWorkspaceOption: false,
      resetInPane,
      consumedOrigins: ctx.consumedOrigins,
      modelCache: ctx.modelCache,
      hooks: ctx.hooks,
      isClosed: ctx.isClosed,
      reqSignal: signal,
    });
    if (!eligible || eligible.agentId !== origin.agentId || ctx.isClosed() || signal.aborted) return null;
    nativeDefaultSelectable = await resolveNativeDefaultSelectable(ctx.adapter, ctx.modelCache, {
      allowFastRead: true,
      cwd: input.config.cwd,
      signal,
    });
    if (ctx.isClosed() || signal.aborted || ctx.consumedOrigins.has(origin.agentId)) return null;
    // The draft's config as the send path passes it: a carried-over `native-default` stays a launch-only choice.
    const previous = await liveSessionRef(deps.listAgents, eligible, signal);
    const launched = await resetInPane(input.config, eligible, signal);
    if (!launched) return null;
    let freshRef: AgentSessionRef | null =
      launched.sessionRef && !sameSession(ctx.adapter, launched.sessionRef, previous) ? launched.sessionRef : null;
    if (
      !freshRef &&
      launched.freshProcess &&
      ctx.adapter.sessionRefTiming === "lazy"
    ) {
      // Lazy-ref adapters (e.g. agy, codex, claude without hooks) legitimately report no sessionRef at turn 0: record
      // the verified process and what its pane shows instead of waiting for one. A ref that arrives later is accepted
      // by the first message only while that baseline still holds (`matchesEagerFreshOrigin`).
      const settled = await settleFreshPane(deps, launched, signal);
      if (settled?.ref && !sameSession(ctx.adapter, settled.ref, previous)) {
        freshRef = settled.ref;
      } else if (settled) {
        return {
          ref: null,
          freshProcess: { ...launched.freshProcess, activity: settled.activity, previousRef: previous },
          ...(launched.resolvedConfig ? { resolvedConfig: launched.resolvedConfig } : {}),
          ...(launched.configureAttempted ? { configureAttempted: true } : {}),
          ...(launched.omittedModel ? { omittedModel: launched.omittedModel } : {}),
        };
      }
    }
    if (!freshRef) {
      freshRef = await waitForFreshRef(deps.listAgents, launched, previous, signal, Date.now, ctx.adapter);
    }
    if (!freshRef) return null;
    return {
      ref: freshRef,
      ...(launched.resolvedConfig ? { resolvedConfig: launched.resolvedConfig } : {}),
      ...(launched.configureAttempted ? { configureAttempted: true } : {}),
      ...(launched.omittedModel ? { omittedModel: launched.omittedModel } : {}),
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    deps?.releasePin();
  }
}
