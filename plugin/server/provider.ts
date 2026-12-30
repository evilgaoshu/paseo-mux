import { BackendError, type SubscriptionDescriptor } from "./backend/types.js";
import {
  negotiateProviderCapabilities,
  type ProviderCatalogOptions,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import type { HarnessAdapter } from "./harness/types.js";
import { createResolver, type AdapterResolver } from "./harness/resolve.js";
import { isCompositeBackendClient, type PaneBackendClient } from "./backend/composite.js";
import { listPaneTargets } from "./backend/targets.js";
import type { Binding } from "./binding.js";
import { launchAgent, type LaunchResult } from "./launch.js";
import type { ResetOrigin } from "./reset.js";
import { MuxHarnessSession } from "./session.js";
import { capabilitiesFor, type SessionDeps } from "./session-types.js";
import { SubsessionRegistry } from "./subsession-registry.js";
import { ModelCache } from "./config.js";
import type { BoundSessions, OpenSessions } from "./bound-sessions.js";
import type { FinishedUnseenStore } from "./finished-unseen.js";
import type { SettledHeadStore } from "./settled-head-store.js";
import type { PendingSteerStore } from "./pending-steers.js";
import { paneClaims } from "./pane-claims.js";
import type { PaseoSessionApi } from "./host.js";
import {
  buildProviderInstallation,
  checkProviderStatus,
  createCatalogLoader,
  getProviderCatalogCacheKey,
  handleSessionsDiscovery,
} from "./provider-catalog.js";
import { handleSessionOpen, type PinnedSessionDeps } from "./provider-open.js";
import { createConsumedOriginTracker } from "./provider-origin.js";
import { createPreResetStore } from "./origin-pre-reset.js";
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
  /** Shared store of settled transcript heads (see `SessionDeps.settledHeads`). */
  settledHeads?: SettledHeadStore;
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
  /** Optional callback fired when an open session's pending approval/question card state changes. */
  onApprovalChange?: () => void;
  /** Optional callback fired when an open session freezes read-only. */
  onSessionFreeze?: () => void;
  /** Optional callback fired when a session's non-blocking terminal overlay state changes. */
  onOverlayChange?: () => void;
  /** Optional override for inspecting a harness CLI version in `installation.inspect`. */
  inspectCliVersion?: (adapter: HarnessAdapter, signal: AbortSignal) => Promise<string | null>;
  /** Optional backend reference pin held for the lifetime of an open session; returns an idempotent release function. */
  pinBackend?: (backend: PaneBackendClient) => () => void;
}

const CANCELLABLE_REQUEST_TYPES = new Set<ProviderInput["type"]>([
  "catalog",
  "sessions",
  "session.open",
  "session.can_stop_runtime",
]);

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
  const modelCache = new ModelCache({
    canLaunch: Boolean(adapter.launch),
    ...(adapter.permissionModes ? { permissionModes: adapter.permissionModes } : {}),
  });
  const consumedOrigins = createConsumedOriginTracker();
  const preResets = createPreResetStore();
  const installation = buildProviderInstallation(adapter, hooks);
  return {
    id: `mux-${adapter.id}`,
    label: `${adapter.label} (Mux)`,
    description: adapter.launch
      ? `Run or attach ${adapter.label} in a live terminal pane (herdr-core, Rex (Experimental), or tmux)`
      : "Attach an existing terminal agent pane in herdr-core, Rex (Experimental), or tmux",
    ...(adapter.icon ? { icon: adapter.icon } : {}),
    ...(adapter.docsUrl ? { docsUrl: adapter.docsUrl } : {}),
    ...(installation ? { installation } : {}),
    ...(adapter.catalogRefresh ? { catalogRefresh: adapter.catalogRefresh } : {}),
    getCatalogCacheKey: (options: ProviderCatalogOptions) => getProviderCatalogCacheKey(adapter, options, modelCache),
    status: () => checkProviderStatus(adapter, client),
    async connect(request) {
      if (!request.versions.includes(1)) throw new Error("Provider protocol version 1 is required");
      const capabilities = negotiateProviderCapabilities(request.capabilities, capabilitiesFor(adapter));
      const listeners = new Set<(event: ProviderEvent) => void>();
      const sessions = new Map<string, MuxHarnessSession>();
      const subsessions = new SubsessionRegistry();
      const claims = new Map<MuxHarnessSession, () => void>();
      const cancellable = new Map<string, AbortController>();
      const controller = new AbortController();
      let closed = false;
      const isClosed = () => closed;
      const emit = (event: ProviderEvent) => {
        if (closed) return;
        if (
          (event.type === "session.ready" ||
            event.type === "catalog" ||
            event.type === "sessions" ||
            event.type === "session.can_stop_runtime") &&
          event.requestId
        ) {
          cancellable.delete(event.requestId);
        }
        for (const listener of listeners) listener(event);
      };
      // Each session pins the socket and the backend session it opened on: a settings change applies to new
      // operations only and never moves an open chat to another backend daemon (P3.7A).
      const sessionDeps = async (): Promise<PinnedSessionDeps> => {
        const socketPath = await getSocketPath();
        const backend = await client();
        const rawRelease = hooks.pinBackend?.(backend);
        let pinReleased = false;
        const releasePin = (): void => {
          if (pinReleased) return;
          pinReleased = true;
          rawRelease?.();
        };
        try {
          const compactTimeline = hooks.isCompactTimelineEnabled ? await hooks.isCompactTimelineEnabled() : true;
          const request: SessionDeps["request"] = (method, params, options) => backend.request(method, params, options);
          return {
            socketPath,
            releasePin,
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
            subsessionRegistry: subsessions,
            isMainSession: (id) => sessions.has(id),
            ...(hooks.getPaseo ? { getPaseo: hooks.getPaseo } : {}),
            ...(hooks.finishedUnseen ? { finishedUnseen: hooks.finishedUnseen } : {}),
            ...(hooks.settledHeads ? { settledHeads: hooks.settledHeads } : {}),
            ...(hooks.pendingSteers ? { pendingSteers: hooks.pendingSteers } : {}),
            ...(hooks.approvalSleep ? { approvalSleep: hooks.approvalSleep } : {}),
            ...(hooks.onApprovalChange ? { onApprovalChange: hooks.onApprovalChange } : {}),
            ...(hooks.onSessionFreeze ? { onSessionFreeze: hooks.onSessionFreeze } : {}),
            ...(hooks.onOverlayChange ? { onOverlayChange: hooks.onOverlayChange } : {}),
            ...(hooks.bindHistoryDelayMs !== undefined ? { bindHistoryDelayMs: hooks.bindHistoryDelayMs } : {}),
            ...(hooks.isEnabled ? { isEnabled: hooks.isEnabled } : {}),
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
        } catch (error) {
          releasePin();
          throw error;
        }
      };

      const claim = (session: MuxHarnessSession, socketPath: string, terminalId = session.state.binding.terminalId) => {
        const release = paneClaims.claim(socketPath, terminalId, session);
        if (!release) throw new Error(`This ${adapter.label} agent is already open in another conversation`);
        claims.set(session, release);
      };
      const register = (sessionId: string, binding: Binding, deps: PinnedSessionDeps, claimOnRegister = true): MuxHarnessSession | null => {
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
          deps.releasePin();
        }, { once: true });
        if (closed) { session.close(); return null; }
        try { if (claimOnRegister && binding.terminalId) claim(session, deps.socketPath); }
        catch (error) { session.close(); throw error; }
        sessions.set(sessionId, session);
        hooks.openSessions?.add(session);
        return session;
      };

      const catalogLoader = createCatalogLoader({
        adapter,
        modelCache,
        sessions,
        connectionSignal: controller.signal,
        isClosed,
        emit,
      });

      const openContext = {
        adapter,
        resolver,
        capabilities,
        client,
        sessions,
        claims,
        consumedOrigins,
        preResets,
        modelCache,
        hooks,
        isClosed,
        emit,
        sessionDeps,
        claim,
        register,
      };

      const dispatch = async (input: ProviderInput, reqSignal: AbortSignal): Promise<void> => {
        if (closed || reqSignal.aborted) return;
        // Read-only subsessions are routed before main sessions and never touch any terminal/backend.
        if (subsessions.handleInput(input, emit)) return;
        switch (input.type) {
          case "request.cancel":
            return;
          case "session.can_stop_runtime": {
            const session = sessions.get(input.sessionId);
            const canStop = !session || session.isAborted || (session.state.outcome !== "active" && !session.resume.busy);
            if (closed || reqSignal.aborted) return;
            emit({
              type: "session.can_stop_runtime",
              requestId: input.requestId,
              sessionId: input.sessionId,
              canStop,
            });
            return;
          }
          case "catalog":
            await catalogLoader.load(input, reqSignal);
            return;
          case "sessions":
            await handleSessionsDiscovery(
              { adapter, resolver, client, isEnabled: hooks.isEnabled, isClosed, emit },
              input,
              reqSignal,
            );
            return;
          case "session.open":
            await handleSessionOpen(openContext, input, reqSignal);
            return;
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
          if (input.type === "request.cancel") {
            const ac = cancellable.get(input.requestId);
            if (ac) {
              cancellable.delete(input.requestId);
              ac.abort(new DOMException("Request canceled", "AbortError"));
            }
            return;
          }
          let reqController: AbortController | undefined;
          if (CANCELLABLE_REQUEST_TYPES.has(input.type) && "requestId" in input) {
            reqController = new AbortController();
            cancellable.set(input.requestId, reqController);
          }
          const reqSignal = reqController
            ? AbortSignal.any([controller.signal, reqController.signal])
            : controller.signal;
          queueMicrotask(() => {
            if (closed || reqController?.signal.aborted) {
              if (reqController && "requestId" in input && cancellable.get(input.requestId) === reqController) {
                cancellable.delete(input.requestId);
              }
              return;
            }
            // Taken before dispatch, so a failed prompt is settled by the session that received it even if it closed meanwhile.
            const promptSession = input.type === "session.prompt" ? sessions.get(input.sessionId) : undefined;
            void dispatch(input, reqSignal)
              .catch((error: unknown) => {
                if (closed || reqController?.signal.aborted) return;
                const message = error instanceof Error ? error.message : String(error);
                if (input.type === "session.prompt") {
                  // Through the session's prompt controller: duplicate waiters get the result, replays match it, and the
                  // code is only `not_written` when that is provable. With no session, nothing reached any terminal.
                  if (promptSession) void promptSession.promptFailed(input.prompt, message);
                  else emit({ type: "session.prompt_result", sessionId: input.sessionId, clientMessageId: input.prompt.clientMessageId,
                    result: { type: "failed", error: { message, code: "not_written" } } });
                } else if ("requestId" in input) emit({ type: "request.failed", requestId: input.requestId, error: { message } });
              })
              .finally(() => {
                if (reqController && "requestId" in input && cancellable.get(input.requestId) === reqController) {
                  cancellable.delete(input.requestId);
                }
              });
          });
        },
        onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        async close() {
          closed = true;
          controller.abort();
          for (const ac of cancellable.values()) ac.abort(new DOMException("Provider connection closed", "AbortError"));
          cancellable.clear();
          for (const session of sessions.values()) session.close();
          sessions.clear();
          subsessions.clear();
          listeners.clear();
        },
      } satisfies ProviderConnection;
    },
  };
}
