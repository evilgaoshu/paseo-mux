import type { AgentSessionRef } from "./backend/protocol.js";
import type { PinnedSessionDeps, ProviderOpenContext, SessionOpenInput } from "./provider-open.js";
import {
  buildResetInPane,
  resolveEligibleOrigin,
  resolveNativeDefaultSelectable,
  type ParsedOrigin,
} from "./provider-origin.js";
import { archivedRecently, PRE_RESET_TIMEOUT_MS } from "./origin-pre-reset.js";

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
  if (ctx.consumedOrigins.has(origin.agentId) || store.has(origin.agentId)) return;
  let settle!: (ref: AgentSessionRef | null) => void;
  const result = new Promise<AgentSessionRef | null>((resolve) => {
    settle = resolve;
  });
  if (!store.start(origin.agentId, { result })) return;
  void runPreReset(ctx, input, origin, getPaseo).then(settle, () => settle(null));
}

async function runPreReset(
  ctx: ProviderOpenContext,
  input: SessionOpenInput,
  origin: ParsedOrigin,
  getPaseo: NonNullable<ProviderOpenContext["hooks"]["getPaseo"]>,
): Promise<AgentSessionRef | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PRE_RESET_TIMEOUT_MS);
  const signal = controller.signal;
  let deps: PinnedSessionDeps | undefined;
  try {
    if (!(await archivedRecently(getPaseo(), origin.agentId, signal))) return null;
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
    const launched = await resetInPane(input.config, eligible, signal);
    return launched?.sessionRef ?? null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    deps?.releasePin();
  }
}
