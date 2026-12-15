import { z } from "zod";
import type { ProviderInput } from "@getpaseo/plugin/server/provider";
import type { HarnessAdapter } from "./harness/types.js";
import type { AdapterResolver } from "./harness/resolve.js";
import { backendKindOfBackendId } from "./backend/composite.js";
import type { AgentInfo } from "./backend/protocol.js";
import type { LaunchResult } from "./launch.js";
import { resetAgentInPane, type ResetOrigin } from "./reset.js";
import { liveChat, muxChats, paneProcesses } from "./rpc-chats.js";
import type { MuxHarnessSession } from "./session.js";
import type { SessionDeps } from "./session-types.js";
import type { OpenSessions } from "./bound-sessions.js";
import type { PendingSteerStore } from "./pending-steers.js";
import { paneClaims } from "./pane-claims.js";
import type { PaseoSessionApi } from "./host.js";
import { MUX_BACKEND_OPTION, MUX_ORIGIN_OPTION, NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import { remoteHostOf } from "../shared/remote.js";

const OriginOptionSchema = z.object({
  terminalId: z.string().min(1),
  paneId: z.string().min(1).optional(),
  agentId: z.string().min(1),
  model: z.string().nullable().optional(),
  thinkingOption: z.string().nullable().optional(),
});
const MAX_CONSUMED_ORIGINS = 512;

export interface ParsedOrigin {
  readonly terminalId: string;
  readonly paneId?: string;
  readonly agentId: string;
  readonly model?: string;
  readonly thinkingOption?: string;
}
export type ResetInPaneFn = (
  config: Parameters<NonNullable<SessionDeps["launch"]>>[0],
  origin: ResetOrigin,
  signal: AbortSignal,
) => Promise<LaunchResult | null>;

export interface ConsumedOriginTracker {
  has(agentId: string): boolean;
  remember(agentId: string): void;
}

export function createConsumedOriginTracker(): ConsumedOriginTracker {
  const consumedOrigins = new Set<string>();
  return {
    has: (agentId: string) => consumedOrigins.has(agentId),
    remember(agentId: string): void {
      if (!consumedOrigins.has(agentId) && consumedOrigins.size >= MAX_CONSUMED_ORIGINS) {
        const oldest = consumedOrigins.values().next().value;
        if (oldest !== undefined) consumedOrigins.delete(oldest);
      }
      consumedOrigins.add(agentId);
    },
  };
}

export function buildResetInPane(
  adapter: HarnessAdapter,
  deps: Pick<SessionDeps, "request" | "capabilities">,
  hooks: { launch?: SessionDeps["launch"]; resetInPane?: ResetInPaneFn },
): ResetInPaneFn | null {
  return (
    hooks.resetInPane ??
    (!hooks.launch
      ? (cfg, orig, sig) =>
          resetAgentInPane(
            {
              request: deps.request,
              ...(deps.capabilities ? { capabilities: deps.capabilities } : {}),
            },
            adapter,
            cfg,
            orig,
            sig,
          )
      : null)
  );
}

export interface ResolveEligibleOriginParams {
  adapter: HarnessAdapter;
  resolver: AdapterResolver;
  deps: Pick<SessionDeps, "listAgents" | "request">;
  inputConfig: Extract<ProviderInput, { type: "session.open" }>["config"];
  hasWorkspaceOption: boolean;
  resetInPane: ResetInPaneFn | null;
  consumedOrigins: ConsumedOriginTracker;
  hooks: {
    openSessions?: OpenSessions;
    getPaseo?: () => PaseoSessionApi | null;
    isAgentArchived?: (agentId: string) => boolean;
  };
  isClosed: () => boolean;
  reqSignal: AbortSignal;
}

export async function resolveEligibleOrigin(params: ResolveEligibleOriginParams): Promise<ParsedOrigin | null> {
  const { adapter, resolver, deps, inputConfig, hasWorkspaceOption, resetInPane, consumedOrigins, hooks, isClosed, reqSignal } = params;
  const originRaw = inputConfig.providerOptions?.[MUX_ORIGIN_OPTION];
  const parsedOrigin =
    originRaw !== undefined && originRaw !== null ? OriginOptionSchema.safeParse(originRaw) : null;
  const explicitBackendOpt = inputConfig.providerOptions?.[MUX_BACKEND_OPTION];
  const explicitBackendKind =
    explicitBackendOpt === "herdr-core" || explicitBackendOpt === "rex" || explicitBackendOpt === "tmux"
      ? explicitBackendOpt
      : null;
  const originMatchesExplicitTarget =
    !hasWorkspaceOption &&
    (!explicitBackendKind ||
      !parsedOrigin?.success ||
      backendKindOfBackendId(parsedOrigin.data.terminalId) === explicitBackendKind);
  const currentAgentId = inputConfig.env?.PASEO_AGENT_ID || null;

  if (
    !parsedOrigin?.success ||
    !originMatchesExplicitTarget ||
    resetInPane === null ||
    parsedOrigin.data.agentId === currentAgentId ||
    consumedOrigins.has(parsedOrigin.data.agentId) ||
    remoteHostOf(parsedOrigin.data.terminalId) !== null ||
    (parsedOrigin.data.paneId && remoteHostOf(parsedOrigin.data.paneId) !== null) ||
    (hooks.openSessions?.byAgentId(parsedOrigin.data.agentId).length ?? 0) !== 0
  ) {
    return null;
  }

  const rawCandidate = parsedOrigin.data;
  const originModel = typeof rawCandidate.model === "string" && rawCandidate.model.trim() ? rawCandidate.model.trim() : undefined;
  const originThinking =
    typeof rawCandidate.thinkingOption === "string" && rawCandidate.thinkingOption.trim()
      ? rawCandidate.thinkingOption.trim()
      : undefined;
  const candidate: ParsedOrigin = {
    terminalId: rawCandidate.terminalId,
    ...(rawCandidate.paneId ? { paneId: rawCandidate.paneId } : {}),
    agentId: rawCandidate.agentId,
    ...(originModel ? { model: originModel } : {}),
    ...(originThinking ? { thinkingOption: originThinking } : {}),
  };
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
  if (isClosed() || reqSignal.aborted) return null;
  if (allowReuse && typeof paseo?.agents?.list === "function") {
    const listFn = paseo.agents.list.bind(paseo.agents);
    const [liveAgents, chats] = await Promise.all([
      deps.listAgents(reqSignal, candidate.terminalId).catch(() => []),
      muxChats({ agents: { list: listFn } } as never, resolver.all ?? [adapter], { signal: reqSignal }).catch(() => []),
    ]);
    if (isClosed() || reqSignal.aborted) return null;
    if (!knownArchived && chats.some((chat) => chat.agentId === candidate.agentId)) {
      allowReuse = false;
    }
    if (allowReuse) {
      const liveMap = new Map(
        liveAgents.map((agent): [string, AgentInfo] => [agent.terminal_id, agent]),
      );
      const processes = await paneProcesses(chats, liveMap, resolver, deps.request, { signal: reqSignal }).catch(() => undefined);
      if (isClosed() || reqSignal.aborted) return null;
      const hasOtherOwner = chats.some(
        (chat) =>
          chat.terminalId === candidate.terminalId &&
          chat.agentId !== candidate.agentId &&
          chat.agentId !== currentAgentId &&
          Boolean(liveChat(chat, liveMap, resolver, processes, { openSessions: hooks.openSessions })),
      );
      if (hasOtherOwner) allowReuse = false;
    }
  }
  if (isClosed() || reqSignal.aborted) return null;
  if (allowReuse && !consumedOrigins.has(candidate.agentId)) {
    return candidate;
  }
  return null;
}

export interface WrapLaunchWithOriginReuseParams {
  adapter: HarnessAdapter;
  session: MuxHarnessSession;
  deps: SessionDeps & { socketPath: string };
  claims: Map<MuxHarnessSession, () => void>;
  claim: (session: MuxHarnessSession, socketPath: string, terminalId?: string) => void;
  eligibleOrigin: ParsedOrigin | null;
  resetInPane: ResetInPaneFn | null;
  consumedOrigins: ConsumedOriginTracker;
  pendingSteers?: PendingSteerStore;
  /** Preserve an explicit `native-default` model choice into `resetInPane` without exposing it to `session.create()` or fallback `launch()`. */
  requestedNativeDefaultModel?: boolean;
  isClosed: () => boolean;
}

export function wrapLaunchWithOriginReuse(params: WrapLaunchWithOriginReuseParams): void {
  const {
    adapter,
    session,
    deps,
    claims,
    claim,
    eligibleOrigin,
    resetInPane,
    consumedOrigins,
    pendingSteers,
    requestedNativeDefaultModel,
    isClosed,
  } = params;
  const launch = deps.launch!;
  deps.launch = async (config, signal) => {
    if (eligibleOrigin && resetInPane && !consumedOrigins.has(eligibleOrigin.agentId)) {
      const originRelease = paneClaims.claim(deps.socketPath, eligibleOrigin.terminalId, session);
      if (originRelease) {
        claims.set(session, originRelease);
        consumedOrigins.remember(eligibleOrigin.agentId);
        pendingSteers?.clear(eligibleOrigin.agentId);
        const resetConfig =
          requestedNativeDefaultModel && config.model === undefined
            ? { ...config, model: NATIVE_DEFAULT_MODEL }
            : config;
        const reused = await resetInPane(resetConfig, eligibleOrigin, signal);
        if (reused) {
          if (!isClosed() && !signal.aborted && reused.terminalId !== eligibleOrigin.terminalId) {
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
    if (!isClosed() && !signal.aborted) claim(session, deps.socketPath, launched.terminalId);
    return launched;
  };
}
