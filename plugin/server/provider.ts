import { BackendError } from "./backend/types.js";
import { z } from "zod";
import {
  negotiateProviderCapabilities,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderOptionControl,
  type ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import type { HarnessAdapter, HarnessConfig, PaneObservation } from "./harness/types.js";
import { createResolver, type AdapterResolver } from "./harness/resolve.js";
import { checkBackendStatus } from "./backend/status.js";
import { type SubscriptionDescriptor } from "./backend/types.js";
import { backendKindOfBackendId, isCompositeBackendClient, type PaneBackendClient } from "./backend/composite.js";
import { listPaneTargets } from "./backend/targets.js";
import type { AgentInfo } from "./backend/protocol.js";
import { bindingOf, parseBinding, type Binding } from "./binding.js";
import { discoverSessions } from "./discovery.js";
import { launchAgent, type LaunchResult } from "./launch.js";
import { resetAgentInPane, type ResetOrigin } from "./reset.js";
import { liveChat, muxChats, paneProcesses } from "./rpc-chats.js";
import { MuxHarnessSession, capabilitiesFor, pendingBinding, type SessionDeps } from "./session.js";
import { ModelCache } from "./config.js";
import type { BoundSessions, OpenSessions } from "./bound-sessions.js";
import type { FinishedUnseenStore } from "./finished-unseen.js";
import type { PendingSteerStore } from "./pending-steers.js";
import { paneClaims } from "./pane-claims.js";
import type { PaseoSessionApi } from "./host.js";
import { MUX_BACKEND_OPTION, MUX_BIND_OPTION, MUX_ORIGIN_OPTION, MUX_WORKSPACE_OPTION, NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import { remoteHostOf } from "../shared/remote.js";
import { availableLaunchBackends, type BackendKind } from "../shared/rpc.js";
import type { BackendMode, LaunchBackend } from "../shared/settings.js";

export interface ProviderHooks {
  /** Factory for the backend client (the composite herdr-core + Rex + tmux backend in production). */
  createClient?: () => Promise<PaneBackendClient>;
  /**
   * Adapter routing for new work (discovery, muxBind): a specific kind match in the shared
   * resolver wins over this provider's adapter. Defaults to a resolver over this one adapter.
   */
  resolver?: AdapterResolver;
  /** Override the agent launcher (tests); defaults to `launchAgent` over the backend socket. */
  launch?: SessionDeps["launch"];
  /** Override in-place `/clear` / `/new` pane reset (tests); defaults to `resetAgentInPane` when `launch` is not overridden. */
  resetInPane?: (
    config: Parameters<NonNullable<SessionDeps["launch"]>>[0],
    origin: ResetOrigin,
    signal: AbortSignal,
  ) => Promise<LaunchResult | null>;
  /** True when Paseo already notified `agent.archive.after` for `agentId`. */
  isAgentArchived?: (agentId: string) => boolean;
  /** Plugin `enable<Harness>` toggle: false means no new discovery or launch; already-open sessions keep working. */
  isEnabled?: () => Promise<boolean>;
  /** Plugin `compactTimeline` toggle: true (default) collapses consecutive thinking/tool calls into compact plugin rows. */
  isCompactTimelineEnabled?: () => Promise<boolean>;
  /** Tests: shorten the fallback wait before a bound session re-sends its history. */
  bindHistoryDelayMs?: number;
  /** Shared with the management RPCs so `mux.chat.ready` can flush a bound chat's history. */
  boundSessions?: BoundSessions;
  /** Shared with the management RPCs so they can reach an open conversation by its Paseo agent id. */
  openSessions?: OpenSessions;
  /** Shared finished-unseen state store (cleared on bind/create/prompt; updated on live turn events). */
  finishedUnseen?: FinishedUnseenStore;
  /** Shared live pending-steer state store keyed by Paseo `agentId`. */
  pendingSteers?: PendingSteerStore;
  /** The Paseo API handle captured from a lifecycle hook (null until one has fired). */
  getPaseo?: () => PaseoSessionApi | null;
  /**
   * When true, `session.open` with no persistence, no `muxBind`, and no `PASEO_AGENT_ID` in `config.env`
   * is treated as a Paseo 0.19+ `listDraftControls` probe and returns an empty ready session without launching a terminal.
   */
  ignoreDraftControlsProbe?: boolean;
  /** Read launch-backend settings (`backendMode`, `defaultLaunchBackend`) for draft controls and launch routing. */
  readLaunchSettings?: () => Promise<{ backendMode: BackendMode; defaultLaunchBackend: LaunchBackend }>;
  /** Tests: replaces the real timer between approval polls. */
  approvalSleep?: SessionDeps["approvalSleep"];
}

/** Paseo 0.19+ optional protocol capabilities absent from @getpaseo/plugin@0.11.2 types. */
const CAN_STOP_RUNTIME_CAPABILITY = "session.can_stop_runtime";
const SESSION_METRICS_CAPABILITY = "session.metrics";
const EXTRA_PROTOCOL_CAPABILITIES = [CAN_STOP_RUNTIME_CAPABILITY, SESSION_METRICS_CAPABILITY] as const;
type CanStopRuntimeInput = { type: typeof CAN_STOP_RUNTIME_CAPABILITY; requestId: string; sessionId: string };
type CanStopRuntimeEvent = { type: typeof CAN_STOP_RUNTIME_CAPABILITY; requestId: string; sessionId: string; canStop: boolean };

const BindOptionSchema = z.object({ terminalId: z.string().min(1), paneId: z.string().optional() });
const OriginOptionSchema = z.object({
  terminalId: z.string().min(1),
  paneId: z.string().min(1).optional(),
  agentId: z.string().min(1),
});
const MAX_CONSUMED_ORIGINS = 512;

const BACKEND_LABELS: Readonly<Record<BackendKind, string>> = {
  "herdr-core": "herdr-core",
  rex: "Rex",
  tmux: "tmux",
};

function buildLaunchBackendControl(
  available: readonly BackendKind[],
  defaultLaunchBackend: LaunchBackend,
): ProviderOptionControl {
  const choices: Array<{ value: string; label: string }> = [
    { value: "auto", label: "Auto" },
    ...available.map((kind) => ({ value: kind, label: BACKEND_LABELS[kind] })),
  ];
  if (defaultLaunchBackend !== "auto" && !available.includes(defaultLaunchBackend)) {
    choices.push({ value: defaultLaunchBackend, label: `${BACKEND_LABELS[defaultLaunchBackend]} (unavailable)` });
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

export function createMuxProvider(
  adapter: HarnessAdapter,
  getSocketPath: () => Promise<string>,
  hooks: ProviderHooks = {},
): ProviderRegistration {
  const client = async (): Promise<PaneBackendClient> => {
    if (!hooks.createClient) throw new BackendError("no_backend", "No terminal backend is configured");
    return hooks.createClient();
  };
  const resolver = hooks.resolver ?? createResolver([adapter]);
  // The model list is install-wide, so it outlives connections.
  const modelCache = new ModelCache({ canLaunch: Boolean(adapter.launch) });
  const consumedOrigins = new Set<string>();
  const rememberConsumedOrigin = (agentId: string): void => {
    if (!consumedOrigins.has(agentId) && consumedOrigins.size >= MAX_CONSUMED_ORIGINS) {
      const oldest = consumedOrigins.values().next().value;
      if (oldest !== undefined) consumedOrigins.delete(oldest);
    }
    consumedOrigins.add(agentId);
  };
  return {
    id: `mux-${adapter.id}`,
    label: `${adapter.label} (Mux)`,
    description: adapter.launch
      ? `Run or attach ${adapter.label} in a live terminal pane (herdr-core, Rex, or tmux)`
      : "Attach an existing terminal agent pane in herdr-core, Rex, or tmux",
    ...(adapter.icon ? { icon: adapter.icon } : {}),
    ...(adapter.catalogRefresh ? { catalogRefresh: adapter.catalogRefresh } : {}),
    async status() {
      try {
        const backend = await client();
        const result = await checkBackendStatus(backend, adapter.muxIntegration);
        if (!result.available) return { available: false, diagnostic: result.diagnostic ?? "No terminal backend is reachable" };
        // Import still works read-only without the companion, so the provider stays available.
        let companion: { ok: boolean; diagnostic?: string } | undefined;
        try { companion = await adapter.inputCompanionStatus?.(); }
        catch (error) { companion = { ok: false, diagnostic: `Input companion check failed: ${String(error)}` }; }
        return companion && !companion.ok
          ? { available: true, diagnostic: companion.diagnostic }
          : { available: true, diagnostic: result.diagnostic };
      } catch (error) {
        return { available: false, diagnostic: `No terminal backend is reachable: ${String(error)}` };
      }
    },
    async connect(request) {
      if (!request.versions.includes(1)) throw new Error("Provider protocol version 1 is required");
      const supportedCapabilities = capabilitiesFor(adapter);
      const negotiated = negotiateProviderCapabilities(request.capabilities, supportedCapabilities);
      const capabilities: readonly string[] = [
        ...negotiated,
        ...EXTRA_PROTOCOL_CAPABILITIES.filter(
          (cap) =>
            request.capabilities.includes(cap) &&
            supportedCapabilities.includes(cap) &&
            !(negotiated as readonly string[]).includes(cap),
        ),
      ];
      const listeners = new Set<(event: ProviderEvent) => void>();
      const sessions = new Map<string, MuxHarnessSession>();
      const claims = new Map<MuxHarnessSession, () => void>();
      const controller = new AbortController();
      let closed = false;
      let catalogInFlight: Promise<HarnessConfig | null> | null = null;
      const emit = (event: ProviderEvent) => { if (!closed) for (const listener of listeners) listener(event); };
      // Each session pins the socket and the backend session it opened on: a settings change applies to new
      // operations only and never moves an open chat to another backend daemon (P3.7A).
      const sessionDeps = async (): Promise<SessionDeps & { socketPath: string }> => {
        const socketPath = await getSocketPath();
        const backend = await client();
        const compactTimeline = hooks.isCompactTimelineEnabled ? await hooks.isCompactTimelineEnabled() : true;
        const request: SessionDeps["request"] = (method, params, options) => backend.request(method, params, options);
        return {
          socketPath,
          adapter,
          listAgents: async (signal?: AbortSignal, terminalId?: string) =>
            listPaneTargets(request, { signal, ...(terminalId ? { terminalId } : {}) }),
          request,
          ...(backend.capabilities ? { capabilities: (paneId?: string) => backend.capabilities!(paneId) } : {}),
          subscribe: async (subscriptions: SubscriptionDescriptor[], options?: { signal?: AbortSignal }) => backend.subscribe(subscriptions, options),
          emit,
          modelCache,
          negotiatedCapabilities: capabilities,
          compactTimeline,
          ...(hooks.getPaseo ? { getPaseo: hooks.getPaseo } : {}),
          ...(hooks.finishedUnseen ? { finishedUnseen: hooks.finishedUnseen } : {}),
          ...(hooks.pendingSteers ? { pendingSteers: hooks.pendingSteers } : {}),
          ...(hooks.approvalSleep ? { approvalSleep: hooks.approvalSleep } : {}),
          routesNewWork: (kind) => resolver.select(kind) === adapter,
          ...(hooks.bindHistoryDelayMs !== undefined ? { bindHistoryDelayMs: hooks.bindHistoryDelayMs } : {}),
          // An adapter without a launch spec is import/bind only; `session.open` refuses to create.
          ...(adapter.launch
            ? {
                launch:
                  hooks.launch ??
                  (async (config, signal) => {
                    const launchSettings = hooks.readLaunchSettings
                      ? await hooks.readLaunchSettings()
                      : isCompositeBackendClient(backend)
                        ? { backendMode: backend.mode, defaultLaunchBackend: "auto" as LaunchBackend }
                        : undefined;
                    return launchAgent(
                      {
                        request,
                        ...(launchSettings
                          ? {
                              backendMode: launchSettings.backendMode,
                              defaultLaunchBackend: launchSettings.defaultLaunchBackend,
                            }
                          : {}),
                      },
                      adapter,
                      config,
                      signal,
                    );
                  }),
              }
            : {}),
        };
      };

      const claim = (session: MuxHarnessSession, socketPath: string, terminalId = session.state.binding.terminalId) => {
        const release = paneClaims.claim(socketPath, terminalId, session);
        if (!release) throw new Error(`This ${adapter.label} agent is already open in another conversation`);
        claims.set(session, release);
      };
      const register = (sessionId: string, binding: Binding, deps: SessionDeps & { socketPath: string }, claimOnRegister = true): MuxHarnessSession | null => {
        const session = new MuxHarnessSession(sessionId, binding, deps);
        deps.claimPane = (terminalId) => {
          const binding = session.state.binding;
          const release = paneClaims.move(deps.socketPath, binding.terminalId, terminalId, session);
          if (!release) {
            claims.get(session)?.();
            claims.delete(session);
            return false;
          }
          claims.set(session, release);
          return true;
        };
        session.signal.addEventListener("abort", () => {
          if (sessions.get(sessionId) === session) sessions.delete(sessionId);
          hooks.boundSessions?.delete(session);
          hooks.openSessions?.delete(session);
          claims.get(session)?.();
          claims.delete(session);
        }, { once: true });
        if (closed) { session.close(); return null; }
        try { if (claimOnRegister && binding.terminalId) claim(session, deps.socketPath); }
        catch (error) { session.close(); throw error; }
        sessions.set(sessionId, session);
        hooks.openSessions?.add(session);
        return session;
      };

      const dispatch = async (input: ProviderInput): Promise<void> => {
        if (closed) return;
        if ((input as ProviderInput | CanStopRuntimeInput).type === CAN_STOP_RUNTIME_CAPABILITY) {
          const req = input as unknown as CanStopRuntimeInput;
          const session = sessions.get(req.sessionId);
          const canStop = !session || session.isAborted || session.state.outcome !== "active";
          const reply: CanStopRuntimeEvent = {
            type: CAN_STOP_RUNTIME_CAPABILITY,
            requestId: req.requestId,
            sessionId: req.sessionId,
            canStop,
          };
          emit(reply as unknown as ProviderEvent);
          return;
        }
        switch (input.type) {
          case "catalog": {
            if (modelCache.stale) {
              // Any live, validated session can list the install-wide models; a failure never fails the catalog.
              let refreshed = false;
              for (const session of sessions.values()) {
                if (await session.config.refreshModels().catch(() => false)) {
                  refreshed = true;
                  break;
                }
              }
              if (!refreshed && typeof adapter.readCatalog === "function") {
                if (!catalogInFlight) {
                  const run = Promise.resolve()
                    .then(() => adapter.readCatalog!({ cwd: input.cwd, signal: controller.signal }))
                    .catch(() => null)
                    .finally(() => {
                      if (catalogInFlight === run) catalogInFlight = null;
                    });
                  catalogInFlight = run;
                }
                const discovered = await catalogInFlight;
                if (discovered && discovered.models.length > 0) modelCache.update(discovered);
              }
            }
            if (closed) return;
            emit({ type: "catalog", requestId: input.requestId, catalog: modelCache.catalog() });
            return;
          }
          case "sessions": {
            if (hooks.isEnabled && !(await hooks.isEnabled())) {
              emit({ type: "sessions", requestId: input.requestId, sessions: [] });
              return;
            }
            const backend = await client();
            const agents = await listPaneTargets(
              (method, params, options) => backend.request(method, params, options),
              { signal: controller.signal },
            );
            if (closed) return;
            const summaries = await discoverSessions(adapter, agents, input, {
              resolver,
              // A pane-mode adapter reads panes through a discovery-scoped observation on this connection.
              ...(adapter.binding === "pane"
                ? {
                    observe: (agent: AgentInfo, signal: AbortSignal): PaneObservation => ({
                      terminalId: agent.terminal_id,
                      paneId: () => agent.pane_id,
                      // The discovery scope must still abort a read whose adapter passed its own, longer-lived signal.
                      request: (method, params, options) => backend.request(method, params, { ...options, signal: options?.signal ? AbortSignal.any([signal, options.signal]) : signal }),
                      signal,
                    }),
                  }
                : {}),
            });
            emit({ type: "sessions", requestId: input.requestId, sessions: summaries });
            return;
          }
          case "session.open": {
            if (sessions.has(input.sessionId)) throw new Error("Session already open");
            if (!input.persistence) {
              if (hooks.isEnabled) {
                const enabled = await hooks.isEnabled();
                if (closed) return;
                if (!enabled) throw new Error(`${adapter.label} is turned off in the Mux plugin settings`);
              }
              const bindOption = input.config.providerOptions?.[MUX_BIND_OPTION];
              const hasBindOption = bindOption !== undefined && bindOption !== null;
              const workspaceOption = input.config.providerOptions?.[MUX_WORKSPACE_OPTION];
              const hasWorkspaceOption = workspaceOption !== undefined && workspaceOption !== null;
              // Paseo 0.19+ `listDraftControls()` / `listDraftCommands()` calls `session.open` with no persistence
              // and `launchContext = undefined` (so `config.env.PASEO_AGENT_ID` is absent) just to read session
              // controls/commands before closing immediately. Answer with an empty ready probe session instead of
              // binding or launching a real terminal — and clear any inherited one-shot options.
              if (hooks.ignoreDraftControlsProbe && !input.config.env?.PASEO_AGENT_ID) {
                emit({
                  type: "session.opened",
                  requestId: input.requestId,
                  sessionId: input.sessionId,
                  restoration: "core",
                  capabilities,
                  cwd: input.config.cwd,
                });
                const controls: ProviderOptionControl[] = [];
                if (adapter.launch && hooks.createClient) {
                  try {
                    const backend = await client();
                    if (closed) return;
                    const launchSettings = hooks.readLaunchSettings
                      ? await hooks.readLaunchSettings()
                      : {
                          backendMode: (isCompositeBackendClient(backend) ? backend.mode : "auto") as BackendMode,
                          defaultLaunchBackend: "auto" as LaunchBackend,
                        };
                    if (closed) return;
                    if (launchSettings.backendMode === "auto" && isCompositeBackendClient(backend)) {
                      const health = await backend.checkHealth();
                      if (closed) return;
                      const available = availableLaunchBackends(health);
                      if (available.length >= 2) {
                        controls.push(buildLaunchBackendControl(available, launchSettings.defaultLaunchBackend));
                      }
                    }
                  } catch {
                    // Draft control discovery is best-effort UX and must never fail the probe.
                  }
                }
                const clearOptions: Record<string, null> = {};
                if (hasBindOption) clearOptions[MUX_BIND_OPTION] = null;
                if (hasWorkspaceOption) clearOptions[MUX_WORKSPACE_OPTION] = null;
                if (controls.length > 0 || Object.keys(clearOptions).length > 0) {
                  emit({
                    type: "session.config",
                    sessionId: input.sessionId,
                    config: {
                      models: [],
                      modes: [],
                      thinkingOptions: [],
                      settings: [],
                      ...(controls.length > 0 ? { controls } : {}),
                      ...(Object.keys(clearOptions).length > 0 ? { providerOptions: clearOptions } : {}),
                    },
                  });
                }
                emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
                return;
              }
              if (hasBindOption) {
                const parsed = BindOptionSchema.safeParse(bindOption);
                if (!parsed.success) throw new Error("Invalid muxBind option: expected { terminalId, paneId? }");
                const requestedRemoteHost = remoteHostOf(parsed.data.terminalId)
                  ?? (parsed.data.paneId ? remoteHostOf(parsed.data.paneId) : null);
                if (requestedRemoteHost) {
                  throw new Error(`Can't bind remote terminal ${parsed.data.terminalId} on host ${requestedRemoteHost}; run Paseo on ${requestedRemoteHost} to chat with remote panes.`);
                }
                const deps = await sessionDeps();
                if (closed) return;
                const agent = (await deps.listAgents(controller.signal)).find((candidate) => candidate.terminal_id === parsed.data.terminalId);
                if (closed) return;
                if (!agent) throw new Error(`The agent in terminal ${parsed.data.terminalId} is no longer running`);
                const agentRemoteHost = remoteHostOf(agent.terminal_id) ?? remoteHostOf(agent.pane_id);
                if (agentRemoteHost) {
                  throw new Error(`Can't bind remote terminal ${agent.terminal_id} on host ${agentRemoteHost}; run Paseo on ${agentRemoteHost} to chat with remote panes.`);
                }
                // New binding: route by kind, so a specific adapter wins over this one even if it is the fallback.
                if (resolver.select(agent.agent) !== adapter) throw new Error(`The agent in terminal ${parsed.data.terminalId} is not a ${adapter.label} agent`);
                const binding = bindingOf(agent, adapter);
                if (sessions.has(input.sessionId)) throw new Error("Session already open");
                const session = register(input.sessionId, binding, deps);
                if (!session) return;
                hooks.boundSessions?.add(session);
                try {
                  const config = { ...input.config };
                  if (config.model === NATIVE_DEFAULT_MODEL) delete config.model;
                  await session.bind(config, input.requestId);
                  if (closed) session.close();
                } catch (error) {
                  const closedMeanwhile = session.isAborted;
                  session.close();
                  if (sessions.get(input.sessionId) === session) sessions.delete(input.sessionId);
                  if (!closedMeanwhile) throw error;
                }
                return;
              }
              // An adapter without a launch spec is import/bind only; refuse before the companion
              // check or any backend I/O, so nothing is started on its behalf.
              if (!adapter.launch) {
                throw new Error(`${adapter.label} agents can't be started from Paseo; start one in a terminal pane and import it instead.`);
              }
              // A created agent on legacy the backend without the input companion would be read-only at once; refuse before launching.
              // On herdr-core / tmux, adapters fall back to backend prompt delivery so launching without a companion still works.
              let companion: { ok: boolean; diagnostic?: string } | undefined;
              try { companion = await adapter.inputCompanionStatus?.(); }
              catch (error) { companion = { ok: false, diagnostic: `Input companion check failed: ${String(error)}` }; }
              if (closed) return;
              if (companion && !companion.ok) {
                let backendAllowsNoCompanion = false;
                if (hooks.createClient) {
                  try {
                    const pong = await (await client()).ping();
                    const caps = pong.capabilities && typeof pong.capabilities === "object"
                      ? (pong.capabilities as { backend?: unknown; availableBackends?: unknown })
                      : undefined;
                    const available = Array.isArray(caps?.availableBackends) ? caps.availableBackends : [];
                    backendAllowsNoCompanion =
                      caps?.backend === "herdr-core" ||
                      caps?.backend === "tmux" ||
                      caps?.backend === "rex" ||
                      available.includes("herdr-core") ||
                      available.includes("tmux") ||
                      available.includes("rex");
                  } catch {
                    backendAllowsNoCompanion = false;
                  }
                }
                if (!backendAllowsNoCompanion) {
                  throw new Error(companion.diagnostic ?? `The ${adapter.label} input companion is not installed`);
                }
              }
              const deps = await sessionDeps();
              if (closed) return;
              if (sessions.has(input.sessionId)) throw new Error("Session already open");
              const originRaw = input.config.providerOptions?.[MUX_ORIGIN_OPTION];
              const parsedOrigin =
                originRaw !== undefined && originRaw !== null ? OriginOptionSchema.safeParse(originRaw) : null;
              const explicitBackendOpt = input.config.providerOptions?.[MUX_BACKEND_OPTION];
              const explicitBackendKind =
                explicitBackendOpt === "herdr-core" || explicitBackendOpt === "rex" || explicitBackendOpt === "tmux"
                  ? explicitBackendOpt
                  : null;
              const originMatchesExplicitTarget =
                !hasWorkspaceOption &&
                (!explicitBackendKind ||
                  !parsedOrigin?.success ||
                  backendKindOfBackendId(parsedOrigin.data.terminalId) === explicitBackendKind);
              const currentAgentId = input.config.env?.PASEO_AGENT_ID || null;
              const resetInPane =
                hooks.resetInPane ??
                (!hooks.launch
                  ? (cfg: typeof input.config, orig: ResetOrigin, sig: AbortSignal) =>
                      resetAgentInPane({ request: deps.request }, adapter, cfg, orig, sig)
                  : null);
              let eligibleOrigin: z.infer<typeof OriginOptionSchema> | null = null;
              if (
                parsedOrigin?.success &&
                originMatchesExplicitTarget &&
                resetInPane !== null &&
                parsedOrigin.data.agentId !== currentAgentId &&
                !consumedOrigins.has(parsedOrigin.data.agentId) &&
                remoteHostOf(parsedOrigin.data.terminalId) === null &&
                (!parsedOrigin.data.paneId || remoteHostOf(parsedOrigin.data.paneId) === null) &&
                (hooks.openSessions?.byAgentId(parsedOrigin.data.agentId).length ?? 0) === 0
              ) {
                const candidate = parsedOrigin.data;
                let allowReuse = true;
                const paseo = hooks.getPaseo?.() ?? null;
                const knownArchived = hooks.isAgentArchived?.(candidate.agentId) === true;
                if (!knownArchived && paseo) {
                  try {
                    const refreshed = await paseo.agents.ref(candidate.agentId).refresh?.();
                    if (refreshed?.agent && !refreshed.agent.archivedAt) allowReuse = false;
                  } catch {
                    // Best-effort check when `refresh` is unsupported or the archived agent was pruned.
                  }
                }
                if (allowReuse && typeof paseo?.agents?.list === "function") {
                  const listFn = paseo.agents.list.bind(paseo.agents);
                  const [liveAgents, chats] = await Promise.all([
                    deps.listAgents(controller.signal, candidate.terminalId).catch(() => []),
                    muxChats({ agents: { list: listFn } } as never, resolver.all ?? [adapter]).catch(() => []),
                  ]);
                  if (!knownArchived && chats.some((chat) => chat.agentId === candidate.agentId)) {
                    allowReuse = false;
                  }
                  if (allowReuse) {
                    const liveMap = new Map(
                      liveAgents.map((agent): [string, AgentInfo] => [agent.terminal_id, agent]),
                    );
                    const processes = await paneProcesses(chats, liveMap, resolver, deps.request).catch(() => undefined);
                    const hasOtherOwner = chats.some(
                      (chat) =>
                        chat.terminalId === candidate.terminalId &&
                        chat.agentId !== candidate.agentId &&
                        chat.agentId !== currentAgentId &&
                        Boolean(liveChat(chat, liveMap, resolver, processes)),
                    );
                    if (hasOtherOwner) allowReuse = false;
                  }
                }
                if (closed) return;
                if (allowReuse && !consumedOrigins.has(candidate.agentId)) {
                  eligibleOrigin = candidate;
                }
              }
              if (sessions.has(input.sessionId)) throw new Error("Session already open");
              const session = register(input.sessionId,
                pendingBinding(adapter, input.config.cwd), deps);
              if (!session) return;
              const launch = deps.launch!;
              deps.launch = async (config, signal) => {
                if (eligibleOrigin && resetInPane && !consumedOrigins.has(eligibleOrigin.agentId)) {
                  const originRelease = paneClaims.claim(deps.socketPath, eligibleOrigin.terminalId, session);
                  if (originRelease) {
                    claims.set(session, originRelease);
                    rememberConsumedOrigin(eligibleOrigin.agentId);
                    hooks.pendingSteers?.clear(eligibleOrigin.agentId);
                    const reused = await resetInPane(config, eligibleOrigin, signal);
                    if (reused) {
                      if (!closed && !signal.aborted && reused.terminalId !== eligibleOrigin.terminalId) {
                        if (!deps.claimPane?.(reused.terminalId)) {
                          throw new Error(`This ${adapter.label} agent is already open in another conversation`);
                        }
                      }
                      return reused;
                    }
                    claims.get(session)?.();
                    claims.delete(session);
                  }
                }
                const launched = await launch(config, signal);
                if (!closed && !signal.aborted) claim(session, deps.socketPath, launched.terminalId);
                return launched;
              };
              try {
                // This launch-only selection must never reach a harness as a literal model ID.
                const config = { ...input.config };
                if (config.model === NATIVE_DEFAULT_MODEL) delete config.model;
                await session.create(config, input.history, input.requestId);
                if (closed) session.close();
              } catch (error) {
                const closedMeanwhile = session.isAborted;
                session.close();
                if (sessions.get(input.sessionId) === session) sessions.delete(input.sessionId);
                // session.close already answered this request's session; nothing more to report.
                if (!closedMeanwhile) throw error;
              }
              return;
            }
            const binding = parseBinding(input.persistence, adapter);
            const deps = await sessionDeps();
            if (closed) return;
            if (sessions.has(input.sessionId)) throw new Error("Session already open");
            const session = register(input.sessionId, binding, deps, false);
            if (!session) return;
            try {
              await session.open(input.config, input.history, input.requestId);
              if (closed) session.close();
            } catch (error) {
              const closedMeanwhile = session.isAborted;
              session.close();
              if (!closedMeanwhile) throw error;
            }
            return;
          }
          case "session.prompt": {
            const session = sessions.get(input.sessionId);
            if (!session) throw new Error("Unknown session");
            await session.prompt(input.prompt);
            return;
          }
          case "session.interrupt": {
            const session = sessions.get(input.sessionId);
            if (!session) throw new Error("Unknown session");
            await session.interrupt(input.requestId);
            return;
          }
          case "session.permission": {
            const session = sessions.get(input.sessionId);
            if (!session) throw new Error("Unknown session");
            await session.approvals.respond(input.permissionId, input.response);
            return;
          }
          case "session.configure": {
            const session = sessions.get(input.sessionId);
            if (!session) throw new Error("Unknown session");
            await session.configure(input.requestId, input.changes);
            return;
          }
          case "session.close":
            sessions.get(input.sessionId)?.close();
            sessions.delete(input.sessionId);
            emit({ type: "session.closed", sessionId: input.sessionId });
            emit({ type: "request.completed", requestId: input.requestId });
            return;
          default:
            if ("requestId" in input) emit({ type: "request.failed", requestId: input.requestId,
              error: { message: `${input.type} is not supported yet` } });
            return;
        }
      };
      return {
        version: 1, capabilities,
        async send(input) {
          if (closed) throw new Error("Provider connection closed");
          queueMicrotask(() => {
            // Taken before dispatch, so a failed prompt is settled by the session that received it even if it closed meanwhile.
            const promptSession = input.type === "session.prompt" ? sessions.get(input.sessionId) : undefined;
            void dispatch(input).catch((error: unknown) => {
              const message = error instanceof Error ? error.message : String(error);
              if (input.type === "session.prompt") {
                // Through the session's prompt controller: duplicate waiters get the result, replays match it, and the
                // code is only `not_written` when that is provable. With no session, nothing reached any terminal.
                if (promptSession) void promptSession.promptFailed(input.prompt, message);
                else emit({ type: "session.prompt_result", sessionId: input.sessionId, clientMessageId: input.prompt.clientMessageId,
                  result: { type: "failed", error: { message, code: "not_written" } } });
              } else if ("requestId" in input) emit({ type: "request.failed", requestId: input.requestId, error: { message } });
            });
          });
        },
        onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        async close() { closed = true; controller.abort(); for (const session of sessions.values()) session.close(); sessions.clear(); listeners.clear(); },
      } satisfies ProviderConnection;
    },
  };
}
