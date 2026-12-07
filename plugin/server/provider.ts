import { BackendError } from "./backend/types.js";
import { z } from "zod";
import {
  negotiateProviderCapabilities,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import type { HarnessAdapter, PaneObservation } from "./harness/types.js";
import { createResolver, type AdapterResolver } from "./harness/resolve.js";
import { checkBackendStatus } from "./backend/status.js";
import { type SubscriptionDescriptor } from "./backend/types.js";
import type { PaneBackendClient } from "./backend/composite.js";
import { listPaneTargets } from "./backend/targets.js";
import type { AgentInfo } from "./backend/protocol.js";
import { bindingOf, parseBinding, type Binding } from "./binding.js";
import { discoverSessions } from "./discovery.js";
import { launchAgent } from "./launch.js";
import { MuxHarnessSession, capabilitiesFor, pendingBinding, type SessionDeps } from "./session.js";
import { ModelCache } from "./config.js";
import type { BoundSessions, OpenSessions } from "./bound-sessions.js";
import { paneClaims } from "./pane-claims.js";
import type { PermissionResponder } from "./host.js";
import { HERDR_BIND_OPTION, NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import type { ShellGate } from "../shared/settings.js";

export interface ProviderHooks {
  /** Factory for the backend client (the composite herdr-core + Rex + tmux backend in production). */
  createClient?: () => Promise<PaneBackendClient>;
  /** Optional hook to stamp the resolved Herdr session name into persistence. */
  getHerdrSession?: () => string | null;
  /**
   * Adapter routing for new work (discovery, herdrBind): a specific kind match in the shared
   * resolver wins over this provider's adapter. Defaults to a resolver over this one adapter.
   */
  resolver?: AdapterResolver;
  /** Override the agent launcher (tests); defaults to `launchAgent` over the Herdr socket. */
  launch?: SessionDeps["launch"];
  /** Plugin `enable<Harness>` toggle: false means no new discovery or launch; already-open sessions keep working. */
  isEnabled?: () => Promise<boolean>;
  /** Tests: shorten the fallback wait before a bound session re-sends its history. */
  bindHistoryDelayMs?: number;
  /** Shared with the management RPCs so `herdr.chat.ready` can flush a bound chat's history. */
  boundSessions?: BoundSessions;
  /** Shared with the management RPCs so `herdr.chat.allow-shell` can reach an open conversation. */
  openSessions?: OpenSessions;
  /** The plugin's `allowShell` gate (default off): the enable epoch the settings UI stored when it last moved the switch on, or null while closed. Absent = closed. Rejects when the setting cannot be read. */
  shellEpoch?: () => Promise<number | null>;
  /** Synchronous, subscription-fed view of {@link shellEpoch}; null = read and closed, `"unknown"` = not read yet or unreadable. */
  shellEpochNow?: () => ShellGate;
  /** The Paseo API handle captured from a lifecycle hook (null until one has fired). */
  getPaseo?: () => PermissionResponder | null;
  /**
   * When true, `session.open` with no persistence, no `herdrBind`, and no `PASEO_AGENT_ID` in `config.env`
   * is treated as a Paseo 0.19+ `listDraftControls` probe and returns an empty ready session without launching a terminal.
   */
  ignoreDraftControlsProbe?: boolean;
  /** Tests: replaces the real timer between approval polls. */
  approvalSleep?: SessionDeps["approvalSleep"];
}

/** Paseo 0.19+ optional protocol capabilities absent from @getpaseo/plugin@0.11.2 types. */
const CAN_STOP_RUNTIME_CAPABILITY = "session.can_stop_runtime";
const SESSION_METRICS_CAPABILITY = "session.metrics";
const EXTRA_PROTOCOL_CAPABILITIES = [CAN_STOP_RUNTIME_CAPABILITY, SESSION_METRICS_CAPABILITY] as const;
type CanStopRuntimeInput = { type: typeof CAN_STOP_RUNTIME_CAPABILITY; requestId: string; sessionId: string };
type CanStopRuntimeEvent = { type: typeof CAN_STOP_RUNTIME_CAPABILITY; requestId: string; sessionId: string; canStop: boolean };

const BindOptionSchema = z.object({ terminalId: z.string().min(1), paneId: z.string().optional(),
  /** Opt this binding into shell input: prompt text may run as commands in a plain shell pane. Default false. */
  allowShell: z.boolean().optional() });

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
  const modelCache = new ModelCache();
  return {
    id: `herdr-${adapter.id}`,
    label: `${adapter.label} (Mux)`,
    description: `Chat with an existing ${adapter.label} agent in herdr-core, Rex, or tmux`,
    ...(adapter.icon ? { icon: adapter.icon } : {}),
    async status() {
      try {
        const herdr = await client();
        const result = await checkBackendStatus(herdr, adapter.herdrIntegration);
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
      const emit = (event: ProviderEvent) => { if (!closed) for (const listener of listeners) listener(event); };
      // Each session pins the socket and Herdr session it opened on: a settings change applies to new
      // operations only and never moves an open chat to another Herdr daemon (P3.7A).
      const sessionDeps = async (): Promise<SessionDeps & { socketPath: string }> => {
        const socketPath = await getSocketPath();
        const herdr = await client();
        const herdrSession = hooks.getHerdrSession?.() ?? null;
        const request: SessionDeps["request"] = (method, params, options) => herdr.request(method, params, options);
        return {
          socketPath,
          adapter,
          listAgents: async (signal?: AbortSignal, options?: { includeShells?: boolean }) => listPaneTargets(request, { signal, ...(options?.includeShells ? { includeShells: true } : {}) }),
          request,
          subscribe: async (subscriptions: SubscriptionDescriptor[], options?: { signal?: AbortSignal }) => herdr.subscribe(subscriptions, options),
          emit,
          modelCache,
          negotiatedCapabilities: capabilities,
          ...(hooks.getPaseo ? { getPaseo: hooks.getPaseo } : {}),
          ...(hooks.approvalSleep ? { approvalSleep: hooks.approvalSleep } : {}),
          getHerdrSession: () => herdrSession,
          ...(hooks.shellEpoch ? { shellEpoch: hooks.shellEpoch } : {}),
          ...(hooks.shellEpochNow ? { shellEpochNow: hooks.shellEpochNow } : {}),
          shellRevoked: (agentId) => hooks.openSessions?.isRevoked(agentId) ?? false,
          routesNewWork: (kind) => resolver.select(kind) === adapter,
          ...(hooks.bindHistoryDelayMs !== undefined ? { bindHistoryDelayMs: hooks.bindHistoryDelayMs } : {}),
          // An adapter without a launch spec is import/bind only; `session.open` refuses to create.
          ...(adapter.launch
            ? { launch: hooks.launch ?? ((config, signal) => launchAgent({ request }, adapter, config, signal)) }
            : {}),
        };
      };

      const claim = (session: MuxHarnessSession, socketPath: string, terminalId = session.state.binding.terminalId) => {
        const release = paneClaims.claim(socketPath, session.state.binding.herdrSession, terminalId, session);
        if (!release) throw new Error(`This ${adapter.label} agent is already open in another conversation`);
        claims.set(session, release);
      };
      const register = (sessionId: string, binding: Binding, deps: SessionDeps & { socketPath: string }, claimOnRegister = true): MuxHarnessSession | null => {
        const session = new MuxHarnessSession(sessionId, binding, deps);
        deps.claimPane = (terminalId) => {
          const binding = session.state.binding;
          const release = paneClaims.move(deps.socketPath, binding.herdrSession, binding.terminalId, terminalId, session);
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
              for (const session of sessions.values()) {
                if (await session.config.refreshModels().catch(() => false)) break;
              }
            }
            emit({ type: "catalog", requestId: input.requestId, catalog: modelCache.catalog() });
            return;
          }
          case "sessions": {
            if (hooks.isEnabled && !(await hooks.isEnabled())) {
              emit({ type: "sessions", requestId: input.requestId, sessions: [] });
              return;
            }
            const herdr = await client();
            const agents = await listPaneTargets(
              (method, params, options) => herdr.request(method, params, options),
              { signal: controller.signal },
            );
            if (closed) return;
            const summaries = await discoverSessions(adapter, agents, input, {
              getHerdrSession: hooks.getHerdrSession,
              resolver,
              // A pane-mode adapter reads panes through a discovery-scoped observation on this connection.
              ...(adapter.binding === "pane"
                ? {
                    observe: (agent: AgentInfo, signal: AbortSignal): PaneObservation => ({
                      terminalId: agent.terminal_id,
                      herdrSession: hooks.getHerdrSession?.() ?? null,
                      paneId: () => agent.pane_id,
                      // The discovery scope must still abort a read whose adapter passed its own, longer-lived signal.
                      request: (method, params, options) => herdr.request(method, params, { ...options, signal: options?.signal ? AbortSignal.any([signal, options.signal]) : signal }),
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
              const bindOption = input.config.providerOptions?.[HERDR_BIND_OPTION];
              if (bindOption !== undefined) {
                const parsed = BindOptionSchema.safeParse(bindOption);
                if (!parsed.success) throw new Error("Invalid herdrBind option: expected { terminalId, paneId? }");
                const deps = await sessionDeps();
                if (closed) return;
                const allowShell = parsed.data.allowShell === true;
                if (allowShell && !adapter.shell) throw new Error(`${adapter.label} conversations cannot take shell input`);
                let allowShellEpoch: number | null = null;
                if (allowShell) {
                  try { allowShellEpoch = (await hooks.shellEpoch?.()) ?? null; } catch (error) {
                    throw new Error(`The Mux plugin settings could not be read, so shell input was not turned on (${error instanceof Error ? error.message : String(error)}); try again`);
                  }
                  if (allowShellEpoch === null) throw new Error("Shell input is turned off in the Mux plugin settings; turn on \"Allow shell input\" there first");
                }
                const agent = (await (allowShell ? deps.listAgents(controller.signal, { includeShells: true }) : deps.listAgents(controller.signal))).find((candidate) => candidate.terminal_id === parsed.data.terminalId);
                if (closed) return;
                if (!agent) throw new Error(`The agent in terminal ${parsed.data.terminalId} is no longer running`);
                if (allowShell && agent.agent) throw new Error(`The terminal backend detects ${agent.agent} in terminal ${parsed.data.terminalId}; shell input applies only to plain shell panes`);
                // New binding: route by kind, so a specific adapter wins over this one even if it is the fallback.
                if (resolver.select(agent.agent) !== adapter) throw new Error(`The agent in terminal ${parsed.data.terminalId} is not a ${adapter.label} agent`);
                const binding = bindingOf(agent, adapter, deps.getHerdrSession?.() ?? null, { allowShell, ...(allowShellEpoch !== null ? { allowShellEpoch } : {}) });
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
              // Paseo 0.19+ `listDraftControls()` calls `session.open` with no persistence, no `herdrBind`, and
              // `launchContext = undefined` (so `config.env.PASEO_AGENT_ID` is absent) just to read session controls
              // before closing immediately. Answer with an empty ready probe session instead of launching a real terminal!
              if (hooks.ignoreDraftControlsProbe && !input.config.env?.PASEO_AGENT_ID) {
                emit({
                  type: "session.opened",
                  requestId: input.requestId,
                  sessionId: input.sessionId,
                  restoration: "core",
                  capabilities,
                  cwd: input.config.cwd,
                });
                emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
                return;
              }
              // An adapter without a launch spec is import/bind only; refuse before the companion
              // check or any Herdr I/O, so nothing is started on its behalf.
              if (!adapter.launch) {
                throw new Error(`${adapter.label} agents can't be started from Paseo; start one in a terminal pane and import it instead.`);
              }
              // A created agent on legacy Herdr without the input companion would be read-only at once; refuse before launching.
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
              const session = register(input.sessionId,
                pendingBinding(adapter, deps.getHerdrSession?.() ?? null, input.config.cwd), deps);
              if (!session) return;
              const launch = deps.launch!;
              deps.launch = async (config, signal) => {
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
            const target = deps.getHerdrSession?.() ?? null;
            if (binding.herdrSession !== target) {
              const name = (session: string | null) => (session ? `the Herdr session "${session}"` : "the current terminal backends");
              throw new Error(`This conversation is bound to a terminal in ${name(binding.herdrSession)}, which the Mux plugin no longer reaches (it now uses ${name(target)}). Its history stays readable; start a new chat to continue.`);
            }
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
          queueMicrotask(() => { void dispatch(input).catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            if (input.type === "session.prompt") emit({ type: "session.prompt_result", sessionId: input.sessionId,
              clientMessageId: input.prompt.clientMessageId, result: { type: "failed", error: { message } } });
            else if ("requestId" in input) emit({ type: "request.failed", requestId: input.requestId, error: { message } });
          }); });
        },
        onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        async close() { closed = true; controller.abort(); for (const session of sessions.values()) session.close(); sessions.clear(); listeners.clear(); },
      } satisfies ProviderConnection;
    },
  };
}
