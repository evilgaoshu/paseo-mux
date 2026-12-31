import { z } from "zod";
import type {
  ProviderCapability,
  ProviderEvent,
  ProviderInput,
  ProviderOptionControl,
} from "@getpaseo/plugin/server/provider";
import type { HarnessAdapter } from "./harness/types.js";
import type { AdapterResolver } from "./harness/resolve.js";
import { backendKindOfBackendId, isCompositeBackendClient, type PaneBackendClient } from "./backend/composite.js";
import { listPaneTargets } from "./backend/targets.js";
import { bindingOf, parseBinding, type Binding } from "./binding.js";
import type { ModelCache } from "./config.js";
import type { MuxHarnessSession } from "./session.js";
import { pendingBinding, type SessionDeps } from "./session-types.js";
import type { BoundSessions, OpenSessions } from "./bound-sessions.js";
import type { PendingSteerStore } from "./pending-steers.js";
import type { PaseoSessionApi } from "./host.js";
import {
  buildResetInPane,
  carriedModelOf,
  parseOriginOption,
  resolveEligibleOrigin,
  resolveNativeDefaultSelectable,
  wrapLaunchWithOriginReuse,
  type ConsumedOriginTracker,
  type ParsedOrigin,
  type ResetInPaneFn,
} from "./provider-origin.js";
import type { PreResetStore } from "./origin-pre-reset.js";
import { startOriginPreReset } from "./provider-pre-reset.js";
import { discoverProviderCommands } from "./provider-commands.js";
import { formatBackendChoiceLabel } from "../shared/experimental.js";
import {
  MUX_BACKEND_OPTION,
  MUX_BIND_OPTION,
  MUX_ORIGIN_OPTION,
  MUX_RESUME_OPTION,
  MUX_WORKSPACE_OPTION,
  NATIVE_DEFAULT_MODEL,
} from "../shared/model.js";
import { remoteHostOf } from "../shared/remote.js";
import { availableLaunchBackends, type BackendKind } from "../shared/rpc.js";
import type { BackendMode, LaunchBackend } from "../shared/settings.js";

const BindOptionSchema = z.object({ terminalId: z.string().min(1), paneId: z.string().optional() });

function buildLaunchBackendControl(
  available: readonly BackendKind[],
  defaultLaunchBackend: LaunchBackend,
): ProviderOptionControl {
  const choices: Array<{ value: string; label: string }> = [
    { value: "auto", label: "Auto" },
    ...available.map((kind) => ({ value: kind, label: formatBackendChoiceLabel(kind) })),
  ];
  if (defaultLaunchBackend !== "auto" && !available.includes(defaultLaunchBackend)) {
    choices.push({ value: defaultLaunchBackend, label: formatBackendChoiceLabel(defaultLaunchBackend, { unavailable: true }) });
  }
  return {
    type: "select",
    key: MUX_BACKEND_OPTION,
    label: "Backend",
    description: "Terminal backend for the new agent pane",
    defaultValue: defaultLaunchBackend,
    choices,
  };
}

export type PinnedSessionDeps = SessionDeps & { socketPath: string; releasePin: () => void };
export type SessionOpenInput = Extract<ProviderInput, { type: "session.open" }>;

export interface ProviderOpenContext {
  adapter: HarnessAdapter;
  resolver: AdapterResolver;
  capabilities: readonly ProviderCapability[];
  client: () => Promise<PaneBackendClient>;
  sessions: Map<string, MuxHarnessSession>;
  claims: Map<MuxHarnessSession, () => void>;
  consumedOrigins: ConsumedOriginTracker;
  /** Eager `/clear` resets started by draft probes; shared by every connection of the provider. */
  preResets?: PreResetStore;
  modelCache?: ModelCache;
  hooks: {
    createClient?: () => Promise<PaneBackendClient>;
    launch?: SessionDeps["launch"];
    resetInPane?: ResetInPaneFn;
    isAgentArchived?: (agentId: string) => boolean;
    isEnabled?: () => Promise<boolean>;
    boundSessions?: BoundSessions;
    openSessions?: OpenSessions;
    pendingSteers?: PendingSteerStore;
    getPaseo?: () => PaseoSessionApi | null;
    ignoreDraftControlsProbe?: boolean;
    readLaunchSettings?: () => Promise<{ backendMode: BackendMode; defaultLaunchBackend: LaunchBackend }>;
  };
  isClosed: () => boolean;
  emit: (event: ProviderEvent) => void;
  sessionDeps: () => Promise<PinnedSessionDeps>;
  claim: (session: MuxHarnessSession, socketPath: string, terminalId?: string) => void;
  register: (sessionId: string, binding: Binding, deps: PinnedSessionDeps, claimOnRegister?: boolean) => MuxHarnessSession | null;
}

/**
 * Whether the first message of a `/clear` or `/new` draft goes to the old chat's pane, so there is no backend to choose.
 * A pane is gone only when its backend answers without it; a failed read keeps it.
 */
async function draftReusesOrigin(
  backend: PaneBackendClient,
  config: SessionOpenInput["config"],
  origin: ParsedOrigin,
  signal: AbortSignal,
): Promise<boolean> {
  const chosen = config.providerOptions?.[MUX_BACKEND_OPTION];
  if (typeof chosen === "string" && chosen !== "auto" && chosen !== backendKindOfBackendId(origin.terminalId)) return false;
  try {
    const panes = await listPaneTargets(
      (method, params, options) => backend.request(method, params, options),
      { signal, terminalId: origin.terminalId },
    );
    return panes.some((pane) => pane.terminal_id === origin.terminalId);
  } catch {
    return true;
  }
}

async function handleDraftControlsProbe(
  ctx: ProviderOpenContext,
  input: SessionOpenInput,
  reqSignal: AbortSignal,
  flags: { hasBindOption: boolean; hasWorkspaceOption: boolean; hasResumeOption: boolean },
): Promise<void> {
  if (ctx.isClosed() || reqSignal.aborted) return;
  ctx.emit({
    type: "session.opened",
    requestId: input.requestId,
    sessionId: input.sessionId,
    restoration: "core",
    capabilities: ctx.capabilities,
    cwd: input.config.cwd,
  });
  // The same probe answers Paseo's draft command list, so a `/clear`, `/new` or `+ New` draft can complete `/` too.
  const commandsRead = discoverProviderCommands(ctx.adapter, input.config.cwd);
  const parsedOrigin = parseOriginOption(
    input.config.providerOptions?.[MUX_ORIGIN_OPTION],
    ctx.adapter,
    ctx.modelCache?.models,
  );
  const origin =
    parsedOrigin && !remoteHostOf(parsedOrigin.terminalId) && !(parsedOrigin.paneId && remoteHostOf(parsedOrigin.paneId))
      ? parsedOrigin
      : null;
  const usableOrigin =
    origin && !ctx.consumedOrigins.has(origin.agentId) && !flags.hasWorkspaceOption && !flags.hasResumeOption ? origin : null;
  let reusesOrigin = usableOrigin !== null;
  const controls: ProviderOptionControl[] = [];
  if (ctx.adapter.launch && ctx.hooks.createClient) {
    try {
      const backend = await ctx.client();
      if (ctx.isClosed() || reqSignal.aborted) return;
      if (usableOrigin) reusesOrigin = await draftReusesOrigin(backend, input.config, usableOrigin, reqSignal);
      if (ctx.isClosed() || reqSignal.aborted) return;
      const launchSettings = ctx.hooks.readLaunchSettings
        ? await ctx.hooks.readLaunchSettings()
        : {
            backendMode: (isCompositeBackendClient(backend) ? backend.mode : "auto") as BackendMode,
            defaultLaunchBackend: "auto" as LaunchBackend,
          };
      if (ctx.isClosed() || reqSignal.aborted) return;
      if (!reusesOrigin && launchSettings.backendMode === "auto" && isCompositeBackendClient(backend)) {
        const health = await backend.checkHealth({ signal: reqSignal });
        if (ctx.isClosed() || reqSignal.aborted) return;
        const available = availableLaunchBackends(health);
        if (available.length >= 2) {
          controls.push(buildLaunchBackendControl(available, launchSettings.defaultLaunchBackend));
        }
      }
    } catch {
      // Draft control discovery is best-effort UX and must never fail the probe.
    }
  }
  if (ctx.isClosed() || reqSignal.aborted) return;
  const clearOptions: Record<string, { model: string } | null> = {};
  if (flags.hasBindOption) clearOptions[MUX_BIND_OPTION] = null;
  if (flags.hasWorkspaceOption) clearOptions[MUX_WORKSPACE_OPTION] = null;
  if (flags.hasResumeOption) clearOptions[MUX_RESUME_OPTION] = null;
  // Only what the draft shows: the composer names the origin pane's backend while this option names a pane. A model
  // that may not be one to ask for stays in it, so the create can tell it from a model the user picks.
  if (parsedOrigin && !reusesOrigin) {
    const { model } = parsedOrigin;
    clearOptions[MUX_ORIGIN_OPTION] = model && ctx.adapter.canRequestModel?.(model) === false ? { model } : null;
  }

  let probeModel: string | undefined;
  let probeThinkingOption: string | undefined;
  let probeMode: string | undefined;
  if (origin && !ctx.consumedOrigins.has(origin.agentId)) {
    if (origin.mode) {
      const rawDraftMode = typeof input.config.mode === "string" ? input.config.mode.trim() : "";
      if (!rawDraftMode) probeMode = origin.mode;
    }
    if (origin.model) {
      const rawDraftModel = typeof input.config.model === "string" ? input.config.model.trim() : "";
      const rawDraftThinking = typeof input.config.thinkingOption === "string" ? input.config.thinkingOption.trim() : "";
      const draftIsNativeDefault = rawDraftModel === NATIVE_DEFAULT_MODEL;
      let shouldEmitOriginConfig = !rawDraftModel;
      if (!shouldEmitOriginConfig && draftIsNativeDefault) {
        const nativeDefaultSelectable = await resolveNativeDefaultSelectable(ctx.adapter, ctx.modelCache, {
          allowFastRead: true,
          cwd: input.config.cwd,
          signal: reqSignal,
        });
        if (ctx.isClosed() || reqSignal.aborted) return;
        shouldEmitOriginConfig = !nativeDefaultSelectable;
      }
      let normalizedDraft: { model?: string; thinkingOption?: string } | null = null;
      if (
        !shouldEmitOriginConfig &&
        rawDraftModel &&
        !draftIsNativeDefault &&
        typeof ctx.adapter.normalizeModelConfig === "function"
      ) {
        normalizedDraft = ctx.adapter.normalizeModelConfig(
          { model: rawDraftModel, thinkingOption: rawDraftThinking || undefined },
          ctx.modelCache?.models,
        );
        if (normalizedDraft.model && normalizedDraft.model !== rawDraftModel) {
          shouldEmitOriginConfig = true;
        }
      }
      if (shouldEmitOriginConfig) {
        probeModel = normalizedDraft?.model ?? origin.model;
        const candidateThinking =
          normalizedDraft?.thinkingOption ??
          (rawDraftThinking || (probeModel === origin.model ? origin.thinkingOption : undefined));
        if (candidateThinking) {
          const catalogModel = ctx.modelCache?.models?.find((model) => model.id === probeModel);
          const validThinking =
            !catalogModel ||
            (catalogModel.thinkingLevels.length > 0 &&
              (candidateThinking !== "off" || catalogModel.allowThinkingOff !== false));
          if (validThinking) probeThinkingOption = candidateThinking;
        }
      }
    }
  }

  if (
    controls.length > 0 ||
    Object.keys(clearOptions).length > 0 ||
    probeModel !== undefined ||
    probeThinkingOption !== undefined ||
    probeMode !== undefined
  ) {
    ctx.emit({
      type: "session.config",
      sessionId: input.sessionId,
      config: {
        ...(probeModel !== undefined ? { model: probeModel } : {}),
        ...(probeThinkingOption !== undefined ? { thinkingOption: probeThinkingOption } : {}),
        ...(probeMode !== undefined ? { mode: probeMode } : {}),
        models: [],
        modes: [...(ctx.adapter.permissionModes?.modes ?? [])],
        thinkingOptions: [],
        ...(controls.length > 0 ? { controls } : {}),
        ...(Object.keys(clearOptions).length > 0 ? { providerOptions: clearOptions } : {}),
      },
    });
  }
  const found = await commandsRead;
  if (ctx.isClosed() || reqSignal.aborted) return;
  if (found && found.commands.length > 0) {
    ctx.emit({ type: "session.commands", sessionId: input.sessionId, commands: found.commands });
  }
  ctx.emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
  if (origin) startOriginPreReset(ctx, input, origin, flags.hasWorkspaceOption || flags.hasResumeOption);
}

async function handleBindSessionOpen(
  ctx: ProviderOpenContext,
  input: SessionOpenInput,
  reqSignal: AbortSignal,
  bindOption: unknown,
): Promise<void> {
  const parsed = BindOptionSchema.safeParse(bindOption);
  if (!parsed.success) throw new Error("Invalid muxBind option: expected { terminalId, paneId? }");
  const requestedRemoteHost = remoteHostOf(parsed.data.terminalId)
    ?? (parsed.data.paneId ? remoteHostOf(parsed.data.paneId) : null);
  if (requestedRemoteHost) {
    throw new Error(`Can't bind remote terminal ${parsed.data.terminalId} on host ${requestedRemoteHost}; run Paseo on ${requestedRemoteHost} to chat with remote panes.`);
  }
  const deps = await ctx.sessionDeps();
  let registered = false;
  try {
    if (ctx.isClosed() || reqSignal.aborted) return;
    // Scope to `terminalId` so backends with an overview snapshot cache (e.g. Rex) inspect the pane live and
    // return the same live `sessionRef` that `validateOnOpen()` will check immediately afterward.
    const agent = (await deps.listAgents(reqSignal, parsed.data.terminalId)).find(
      (candidate) => candidate.terminal_id === parsed.data.terminalId,
    );
    if (ctx.isClosed() || reqSignal.aborted) return;
    if (!agent) throw new Error(`The agent in terminal ${parsed.data.terminalId} is no longer running`);
    const agentRemoteHost = remoteHostOf(agent.terminal_id) ?? remoteHostOf(agent.pane_id);
    if (agentRemoteHost) {
      throw new Error(`Can't bind remote terminal ${agent.terminal_id} on host ${agentRemoteHost}; run Paseo on ${agentRemoteHost} to chat with remote panes.`);
    }
    // New binding: route by kind, so a specific adapter wins over this one even if it is the fallback.
    if (ctx.resolver.select(agent.agent) !== ctx.adapter) throw new Error(`The agent in terminal ${parsed.data.terminalId} is not a ${ctx.adapter.label} agent`);
    const binding = bindingOf(agent, ctx.adapter);
    if (ctx.sessions.has(input.sessionId)) throw new Error("Session already open");
    const session = ctx.register(input.sessionId, binding, deps);
    registered = true;
    if (!session) return;
    ctx.hooks.boundSessions?.add(session);
    const onCancel = () => session.close();
    reqSignal.addEventListener("abort", onCancel, { once: true });
    try {
      if (reqSignal.aborted) {
        session.close();
        return;
      }
      const config = { ...input.config };
      if (typeof config.model === "string" && config.model.trim() === NATIVE_DEFAULT_MODEL) delete config.model;
      delete config.mode;
      await session.bind(config, input.requestId);
      if (ctx.isClosed() || reqSignal.aborted) session.close();
    } catch (error) {
      const closedMeanwhile = session.isAborted;
      session.close();
      if (ctx.sessions.get(input.sessionId) === session) ctx.sessions.delete(input.sessionId);
      if (!closedMeanwhile) throw error;
    } finally {
      reqSignal.removeEventListener("abort", onCancel);
    }
  } finally {
    if (!registered) deps.releasePin();
  }
}

async function ensureCompanionReadyForLaunch(
  ctx: ProviderOpenContext,
  reqSignal: AbortSignal,
  targetWorkspaceId?: string,
): Promise<boolean> {
  // Without the input companion, a created agent is only writable when the target backend declares
  // pre-write guarded writes (`guardedWrite !== "none"`), allowing degraded backend prompt delivery.
  // Otherwise it would be read-only at once, so refuse before launching.
  let companion: { ok: boolean; diagnostic?: string } | undefined;
  try { companion = await ctx.adapter.inputCompanionStatus?.(); }
  catch (error) { companion = { ok: false, diagnostic: `Input companion check failed: ${String(error)}` }; }
  if (ctx.isClosed() || reqSignal.aborted) return false;
  if (companion && !companion.ok) {
    let backendAllowsNoCompanion = false;
    if (ctx.hooks.createClient) {
      try {
        const backend = await ctx.client();
        if (ctx.isClosed() || reqSignal.aborted) return false;
        const caps =
          targetWorkspaceId !== undefined
            ? backend.capabilities?.(targetWorkspaceId)
            : backend.capabilities?.();
        backendAllowsNoCompanion = caps !== undefined && caps.guardedWrite !== "none";
      } catch {
        backendAllowsNoCompanion = false;
      }
    }
    if (!backendAllowsNoCompanion) {
      throw new Error(companion.diagnostic ?? `The ${ctx.adapter.label} input companion is not installed`);
    }
  }
  return !(ctx.isClosed() || reqSignal.aborted);
}

async function handleCreateSessionOpen(
  ctx: ProviderOpenContext,
  input: SessionOpenInput,
  reqSignal: AbortSignal,
  hasWorkspaceOption: boolean,
  hasResumeOption: boolean,
): Promise<void> {
  // An adapter without a launch spec is import/bind only; refuse before the companion
  // check or any backend I/O, so nothing is started on its behalf.
  if (!ctx.adapter.launch) {
    throw new Error(`${ctx.adapter.label} agents can't be started from Paseo; start one in a terminal pane and import it instead.`);
  }
  const rawWorkspaceOption = input.config.providerOptions?.[MUX_WORKSPACE_OPTION];
  const targetWorkspaceId =
    typeof rawWorkspaceOption === "string" && rawWorkspaceOption.trim().length > 0
      ? rawWorkspaceOption.trim()
      : undefined;
  if (!(await ensureCompanionReadyForLaunch(ctx, reqSignal, targetWorkspaceId))) return;
  const deps = await ctx.sessionDeps();
  let registered = false;
  try {
    if (ctx.isClosed() || reqSignal.aborted) return;
    if (ctx.sessions.has(input.sessionId)) throw new Error("Session already open");
    let nativeDefaultSelectable = true;
    const resetInPane = buildResetInPane(ctx.adapter, deps, ctx.hooks, {
      getNativeDefaultSelectable: () => nativeDefaultSelectable,
      modelCache: ctx.modelCache,
    });
    const carriedModel = carriedModelOf(input.config.providerOptions);
    // A resumed session always gets its own pane; an origin pane belongs to another session.
    const eligibleOrigin = hasResumeOption ? null : await resolveEligibleOrigin({
      adapter: ctx.adapter,
      resolver: ctx.resolver,
      deps,
      inputConfig: input.config,
      hasWorkspaceOption,
      resetInPane,
      consumedOrigins: ctx.consumedOrigins,
      modelCache: ctx.modelCache,
      hooks: ctx.hooks,
      isClosed: ctx.isClosed,
      reqSignal,
    });
    if (ctx.isClosed() || reqSignal.aborted) return;
    // Both need the catalog: a carried-over model is kept when it lists it.
    if (eligibleOrigin || carriedModel) {
      nativeDefaultSelectable = await resolveNativeDefaultSelectable(ctx.adapter, ctx.modelCache, {
        allowFastRead: true,
        cwd: input.config.cwd,
        signal: reqSignal,
      });
      if (ctx.isClosed() || reqSignal.aborted) return;
    }
    if (ctx.sessions.has(input.sessionId)) throw new Error("Session already open");
    const session = ctx.register(input.sessionId,
      pendingBinding(ctx.adapter, input.config.cwd), deps);
    registered = true;
    if (!session) return;
    const requestedNativeDefaultModel =
      typeof input.config.model === "string" && input.config.model.trim() === NATIVE_DEFAULT_MODEL;
    wrapLaunchWithOriginReuse({
      adapter: ctx.adapter,
      session,
      deps,
      claims: ctx.claims,
      claim: ctx.claim,
      eligibleOrigin,
      resetInPane,
      consumedOrigins: ctx.consumedOrigins,
      ...(ctx.preResets ? { preResets: ctx.preResets } : {}),
      pendingSteers: ctx.hooks.pendingSteers,
      requestedNativeDefaultModel,
      nativeDefaultSelectable,
      modelCache: ctx.modelCache,
      ...(carriedModel ? { carriedModel } : {}),
      isClosed: ctx.isClosed,
    });
    const onCancel = () => session.close();
    reqSignal.addEventListener("abort", onCancel, { once: true });
    try {
      if (reqSignal.aborted) {
        session.close();
        return;
      }
      // This launch-only selection must never reach a harness as a literal model ID.
      const config = { ...input.config };
      if (requestedNativeDefaultModel) delete config.model;
      await session.create(config, input.history, input.requestId);
      if (ctx.isClosed() || reqSignal.aborted) session.close();
    } catch (error) {
      const closedMeanwhile = session.isAborted;
      session.close();
      if (ctx.sessions.get(input.sessionId) === session) ctx.sessions.delete(input.sessionId);
      // session.close already answered this request's session; nothing more to report.
      if (!closedMeanwhile) throw error;
    } finally {
      reqSignal.removeEventListener("abort", onCancel);
    }
  } finally {
    if (!registered) deps.releasePin();
  }
}

async function handleReopenSession(
  ctx: ProviderOpenContext,
  input: SessionOpenInput,
  reqSignal: AbortSignal,
): Promise<void> {
  const binding = parseBinding(input.persistence!, ctx.adapter);
  const deps = await ctx.sessionDeps();
  let registered = false;
  try {
    if (ctx.isClosed() || reqSignal.aborted) return;
    if (ctx.sessions.has(input.sessionId)) throw new Error("Session already open");
    const session = ctx.register(input.sessionId, binding, deps, false);
    registered = true;
    if (!session) return;
    const onCancel = () => session.close();
    reqSignal.addEventListener("abort", onCancel, { once: true });
    try {
      if (reqSignal.aborted) {
        session.close();
        return;
      }
      session.resume.allow(input.config);
      await session.open(input.config, input.history, input.requestId);
      if (ctx.isClosed() || reqSignal.aborted) session.close();
    } catch (error) {
      const closedMeanwhile = session.isAborted;
      session.close();
      if (!closedMeanwhile) throw error;
    } finally {
      reqSignal.removeEventListener("abort", onCancel);
    }
  } finally {
    if (!registered) deps.releasePin();
  }
}

export async function handleSessionOpen(
  ctx: ProviderOpenContext,
  input: SessionOpenInput,
  reqSignal: AbortSignal,
): Promise<void> {
  if (ctx.sessions.has(input.sessionId)) throw new Error("Session already open");
  if (!input.persistence) {
    if (ctx.hooks.isEnabled) {
      const enabled = await ctx.hooks.isEnabled();
      if (ctx.isClosed() || reqSignal.aborted) return;
      if (!enabled) throw new Error(`${ctx.adapter.label} is turned off in the Mux plugin settings`);
    }
    const bindOption = input.config.providerOptions?.[MUX_BIND_OPTION];
    const hasBindOption = bindOption !== undefined && bindOption !== null;
    const workspaceOption = input.config.providerOptions?.[MUX_WORKSPACE_OPTION];
    const hasWorkspaceOption = workspaceOption !== undefined && workspaceOption !== null;
    const resumeOption = input.config.providerOptions?.[MUX_RESUME_OPTION];
    const hasResumeOption = resumeOption !== undefined && resumeOption !== null;
    // Paseo 0.19+ `listDraftControls()` / `listDraftCommands()` calls `session.open` with no persistence
    // and `launchContext = undefined` (so `config.env.PASEO_AGENT_ID` is absent) just to read session
    // controls/commands before closing immediately. Answer with a ready probe session holding only those instead of
    // binding or launching a real terminal — and clear any inherited one-shot options.
    if (ctx.hooks.ignoreDraftControlsProbe && !input.config.env?.PASEO_AGENT_ID) {
      await handleDraftControlsProbe(ctx, input, reqSignal, { hasBindOption, hasWorkspaceOption, hasResumeOption });
      return;
    }
    if (hasBindOption) {
      await handleBindSessionOpen(ctx, input, reqSignal, bindOption);
      return;
    }
    await handleCreateSessionOpen(ctx, input, reqSignal, hasWorkspaceOption, hasResumeOption);
    return;
  }
  await handleReopenSession(ctx, input, reqSignal);
}
