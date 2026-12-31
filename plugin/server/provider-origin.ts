import { z } from "zod";
import type { ProviderInput } from "@getpaseo/plugin/server/provider";
import type { HarnessAdapter, HarnessModel } from "./harness/types.js";
import type { AdapterResolver } from "./harness/resolve.js";
import { backendKindOfBackendId } from "./backend/composite.js";
import type { AgentInfo } from "./backend/protocol.js";
import type { ModelCache } from "./config.js";
import { isUnrequestableModel } from "./config-capabilities.js";
import type { LaunchResult } from "./launch.js";
import { resetAgentInPane, type ResetOrigin } from "./reset.js";
import { liveChat, muxChats, paneProcesses, type MuxChat } from "./rpc-chats.js";
import type { MuxHarnessSession } from "./session.js";
import type { SessionDeps } from "./session-types.js";
import type { OpenSessions } from "./bound-sessions.js";
import type { PendingSteerStore } from "./pending-steers.js";
import { paneClaims } from "./pane-claims.js";
import { takePreResetOutcome, type PreResetStore } from "./origin-pre-reset.js";
import { originOwnerOf, type OriginOwner, type OriginRecord } from "./origin-owner.js";
import type { PaseoSessionApi } from "./host.js";
import { MUX_BACKEND_OPTION, MUX_ORIGIN_OPTION, NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import { remoteHostOf } from "../shared/remote.js";

const OriginOptionSchema = z.object({
  terminalId: z.string().min(1),
  paneId: z.string().min(1).optional(),
  agentId: z.string().min(1),
  model: z.string().nullable().optional(),
  thinkingOption: z.string().nullable().optional(),
  mode: z.string().nullable().optional(),
});
const MAX_CONSUMED_ORIGINS = 512;
const FAST_CATALOG_READ_TIMEOUT_MS = 500;

export interface ParsedOrigin {
  readonly terminalId: string;
  readonly paneId?: string;
  readonly agentId: string;
  readonly model?: string;
  readonly thinkingOption?: string;
  readonly mode?: string;
  /** From the origin chat's own record, never from the option (see `resolveEligibleOrigin`). */
  readonly owner?: OriginOwner;
}

/** Parse and normalize a raw `muxOrigin` provider option using the adapter's model normalizer when present. */
export function parseOriginOption(
  raw: unknown,
  adapter: HarnessAdapter,
  catalogModels?: readonly HarnessModel[] | null,
): ParsedOrigin | null {
  if (raw === undefined || raw === null) return null;
  const parsed = OriginOptionSchema.safeParse(raw);
  if (!parsed.success) return null;
  const rawCandidate = parsed.data;
  const rawModel =
    typeof rawCandidate.model === "string" && rawCandidate.model.trim() ? rawCandidate.model.trim() : undefined;
  const rawThinking =
    typeof rawCandidate.thinkingOption === "string" && rawCandidate.thinkingOption.trim()
      ? rawCandidate.thinkingOption.trim()
      : undefined;
  const rawMode =
    typeof rawCandidate.mode === "string" && rawCandidate.mode.trim() ? rawCandidate.mode.trim() : undefined;
  const mode =
    rawMode &&
    (!adapter.permissionModes || adapter.permissionModes.modes.some((candidate) => candidate.id === rawMode))
      ? rawMode
      : undefined;
  const normalized =
    typeof adapter.normalizeModelConfig === "function"
      ? adapter.normalizeModelConfig({ model: rawModel, thinkingOption: rawThinking }, catalogModels)
      : {
          ...(rawModel && rawModel !== NATIVE_DEFAULT_MODEL ? { model: rawModel } : {}),
          ...(rawThinking ? { thinkingOption: rawThinking } : {}),
        };
  return {
    terminalId: rawCandidate.terminalId,
    ...(rawCandidate.paneId ? { paneId: rawCandidate.paneId } : {}),
    agentId: rawCandidate.agentId,
    ...(normalized.model ? { model: normalized.model } : {}),
    ...(normalized.thinkingOption ? { thinkingOption: normalized.thinkingOption } : {}),
    ...(mode ? { mode } : {}),
  };
}

/**
 * The model a `/clear`, `/new` or fork draft copied from its old chat. Read from the raw `muxOrigin`, which names no
 * pane once a draft probe found the old one unusable.
 */
export function carriedModelOf(providerOptions: Readonly<Record<string, unknown>> | undefined): string | undefined {
  const parsed = OriginOptionSchema.pick({ model: true }).safeParse(providerOptions?.[MUX_ORIGIN_OPTION]);
  return (parsed.success && parsed.data.model?.trim()) || undefined;
}

/**
 * Determine whether `NATIVE_DEFAULT_MODEL` is a selectable model in this provider's catalog.
 * Never spawns an `"on_demand"` catalog CLI probe on `/clear` or draft controls; performs at most
 * a bounded local catalog read for fast file-backed catalogs when `allowFastRead` is set.
 */
export async function resolveNativeDefaultSelectable(
  adapter: HarnessAdapter,
  modelCache: ModelCache | undefined,
  options?: { allowFastRead?: boolean; cwd?: string; signal?: AbortSignal },
): Promise<boolean> {
  if (modelCache && !modelCache.empty) {
    return modelCache.hasNativeDefaultModel();
  }
  if (!adapter.readCatalog) {
    return true;
  }
  if (adapter.catalogRefresh === "on_demand") {
    return false;
  }
  if (!options?.allowFastRead || options.signal?.aborted) {
    return true;
  }
  const ac = new AbortController();
  const onParentAbort = () => ac.abort();
  options.signal?.addEventListener("abort", onParentAbort, { once: true });
  let timer: NodeJS.Timeout | undefined;
  try {
    const catalog = await Promise.race([
      adapter.readCatalog({ cwd: options.cwd, signal: ac.signal }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          ac.abort();
          resolve(null);
        }, FAST_CATALOG_READ_TIMEOUT_MS);
      }),
    ]);
    if (catalog && catalog.models.length > 0) {
      modelCache?.update(catalog);
      return catalog.models.some((model) => model.id === NATIVE_DEFAULT_MODEL);
    }
  } catch {
    // Fail closed to `true` when fast local catalog discovery cannot confirm.
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onParentAbort);
  }
  return true;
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
  deps: Pick<
    SessionDeps,
    "request" | "capabilities" | "host" | "promptSettleMs" | "configureTimeoutMs" | "configurePollMs" | "now"
  >,
  hooks: { launch?: SessionDeps["launch"]; resetInPane?: ResetInPaneFn },
  options?: { getNativeDefaultSelectable?: () => boolean; modelCache?: ModelCache },
): ResetInPaneFn | null {
  return (
    hooks.resetInPane ??
    (!hooks.launch
      ? (cfg, orig, sig) =>
          resetAgentInPane(
            {
              request: deps.request,
              ...(deps.capabilities ? { capabilities: deps.capabilities } : {}),
              ...(deps.host ? { host: deps.host } : {}),
              ...(deps.promptSettleMs !== undefined ? { promptSettleMs: deps.promptSettleMs } : {}),
              ...(deps.configureTimeoutMs !== undefined ? { configureTimeoutMs: deps.configureTimeoutMs } : {}),
              ...(deps.configurePollMs !== undefined ? { configurePollMs: deps.configurePollMs } : {}),
              ...(deps.now ? { now: deps.now } : {}),
              ...(options?.getNativeDefaultSelectable
                ? { nativeDefaultSelectable: options.getNativeDefaultSelectable() }
                : {}),
              ...(options?.modelCache ? { catalogModels: options.modelCache.models } : {}),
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
  modelCache?: ModelCache;
  hooks: {
    openSessions?: OpenSessions;
    getPaseo?: () => PaseoSessionApi | null;
    isAgentArchived?: (agentId: string) => boolean;
  };
  isClosed: () => boolean;
  reqSignal: AbortSignal;
}

export async function resolveEligibleOrigin(params: ResolveEligibleOriginParams): Promise<ParsedOrigin | null> {
  const { adapter, resolver, deps, inputConfig, hasWorkspaceOption, resetInPane, consumedOrigins, modelCache, hooks, isClosed, reqSignal } = params;
  const originRaw = inputConfig.providerOptions?.[MUX_ORIGIN_OPTION];
  const parsedOrigin = parseOriginOption(originRaw, adapter, modelCache?.models);
  const explicitBackendOpt = inputConfig.providerOptions?.[MUX_BACKEND_OPTION];
  const explicitBackendKind =
    explicitBackendOpt === "herdr-core" || explicitBackendOpt === "rex" || explicitBackendOpt === "tmux"
      ? explicitBackendOpt
      : null;
  const originMatchesExplicitTarget =
    !hasWorkspaceOption &&
    (!explicitBackendKind ||
      !parsedOrigin ||
      backendKindOfBackendId(parsedOrigin.terminalId) === explicitBackendKind);
  const currentAgentId = inputConfig.env?.PASEO_AGENT_ID || null;

  if (
    !parsedOrigin ||
    !originMatchesExplicitTarget ||
    resetInPane === null ||
    parsedOrigin.agentId === currentAgentId ||
    consumedOrigins.has(parsedOrigin.agentId) ||
    remoteHostOf(parsedOrigin.terminalId) !== null ||
    (parsedOrigin.paneId && remoteHostOf(parsedOrigin.paneId) !== null) ||
    (hooks.openSessions?.byAgentId(parsedOrigin.agentId).length ?? 0) !== 0
  ) {
    return null;
  }

  const candidate: ParsedOrigin = parsedOrigin;
  // Reuse resets the pane, so it needs positive evidence. Anything that can't be read is unknown, never "nobody else
  // owns this pane": the replacement chat then launches in a new one.
  const paseo = hooks.getPaseo?.() ?? null;
  const list = paseo?.agents.list;
  if (!paseo || typeof list !== "function") return null;
  const knownArchived = hooks.isAgentArchived?.(candidate.agentId) === true;
  const originChat = await readOriginChat(paseo, candidate.agentId);
  if (!knownArchived && !originChat.archived) return null;
  if (isClosed() || reqSignal.aborted) return null;
  let listed: [AgentInfo[], MuxChat[]];
  try {
    listed = await Promise.all([
      deps.listAgents(reqSignal, candidate.terminalId),
      muxChats({ agents: { list: list.bind(paseo.agents) } } as never, resolver.all ?? [adapter], { signal: reqSignal }),
    ]);
  } catch {
    return null;
  }
  const [liveAgents, chats] = listed;
  if (isClosed() || reqSignal.aborted) return null;
  // The list holds unarchived chats only, so this overrides an archive event seen before the chat came back.
  if (chats.some((chat) => chat.agentId === candidate.agentId)) return null;
  const liveMap = new Map(liveAgents.map((agent): [string, AgentInfo] => [agent.terminal_id, agent]));
  // A pane whose process can't be read keeps its chat as an owner (see `liveChat`).
  const processes = await paneProcesses(chats, liveMap, resolver, deps.request, { signal: reqSignal });
  if (isClosed() || reqSignal.aborted) return null;
  const hasOtherOwner = chats.some(
    (chat) =>
      chat.terminalId === candidate.terminalId &&
      chat.agentId !== currentAgentId &&
      Boolean(liveChat(chat, liveMap, resolver, processes, { openSessions: hooks.openSessions })),
  );
  if (hasOtherOwner || consumedOrigins.has(candidate.agentId)) return null;
  // Without an owner the reset can still start an agent at the pane's idle shell, but never clears or stops one.
  const owner = originOwnerOf(originChat.record, adapter, candidate.terminalId);
  return owner ? { ...candidate, owner } : candidate;
}

/**
 * Paseo's record of the origin chat. `archived` is true only when Paseo says so: the chat is archived, or (`null`) no
 * agent has that id any more.
 */
async function readOriginChat(paseo: PaseoSessionApi, agentId: string): Promise<{ archived: boolean; record?: OriginRecord }> {
  try {
    const refreshed = await paseo.agents.ref(agentId).refresh?.();
    return {
      archived: refreshed === null || Boolean(refreshed?.agent?.archivedAt),
      ...(refreshed?.agent ? { record: refreshed.agent } : {}),
    };
  } catch {
    return { archived: false };
  }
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
  /** Whether `NATIVE_DEFAULT_MODEL` is a selectable catalog entry (default `true`). */
  nativeDefaultSelectable?: boolean;
  modelCache?: ModelCache;
  /** The model the draft copied from its old chat (`carriedModelOf`). */
  carriedModel?: string;
  /** Eager `/clear` resets started from the draft probe, reused here instead of resetting a second time. */
  preResets?: PreResetStore;
  isClosed: () => boolean;
}

function computeResetSeed(params: {
  adapter: HarnessAdapter;
  config: Parameters<NonNullable<SessionDeps["launch"]>>[0];
  eligibleOrigin: ParsedOrigin;
  requestedNativeDefaultModel: boolean;
  nativeDefaultSelectable: boolean;
  catalogModels?: readonly HarnessModel[] | null;
}): { model?: string; thinkingOption?: string; mode?: string } | null {
  const { adapter, config, eligibleOrigin, requestedNativeDefaultModel, nativeDefaultSelectable, catalogModels } = params;
  const rawConfigModel = typeof config.model === "string" ? config.model.trim() : "";
  const rawConfigThinking = typeof config.thinkingOption === "string" ? config.thinkingOption.trim() : "";
  const normalizedConfig =
    typeof adapter.normalizeModelConfig === "function"
      ? adapter.normalizeModelConfig(
          { model: rawConfigModel || undefined, thinkingOption: rawConfigThinking || undefined },
          catalogModels,
        )
      : {
          ...(rawConfigModel && rawConfigModel !== NATIVE_DEFAULT_MODEL ? { model: rawConfigModel } : {}),
          ...(rawConfigThinking ? { thinkingOption: rawConfigThinking } : {}),
        };
  const explicitResetToDefault = requestedNativeDefaultModel && nativeDefaultSelectable;
  const model = normalizedConfig.model ?? (explicitResetToDefault ? undefined : eligibleOrigin.model);
  const sameAsOriginModel = Boolean(model && eligibleOrigin.model && model === eligibleOrigin.model);
  const thinkingOption =
    normalizedConfig.thinkingOption ??
    (!explicitResetToDefault && (sameAsOriginModel || (!model && !eligibleOrigin.model))
      ? eligibleOrigin.thinkingOption
      : undefined);
  const rawConfigMode = typeof config.mode === "string" ? config.mode.trim() : "";
  const validConfigMode =
    rawConfigMode &&
    (!adapter.permissionModes || adapter.permissionModes.modes.some((candidate) => candidate.id === rawConfigMode))
      ? rawConfigMode
      : undefined;
  const mode = validConfigMode ?? eligibleOrigin.mode;
  if (!model && !thinkingOption && !mode) return null;
  return {
    ...(model ? { model } : {}),
    ...(thinkingOption ? { thinkingOption } : {}),
    ...(mode ? { mode } : {}),
  };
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
    nativeDefaultSelectable,
    modelCache,
    carriedModel,
    preResets,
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
        const preReset = await takePreResetOutcome(preResets, eligibleOrigin.agentId, signal);
        const reused = await resetInPane(
          resetConfig,
          preReset
            ? {
                ...eligibleOrigin,
                ...(preReset.ref ? { freshSessionRef: preReset.ref } : {}),
                ...(preReset.freshProcess ? { freshProcess: preReset.freshProcess } : {}),
                ...(preReset.resolvedConfig ? { freshResolvedConfig: preReset.resolvedConfig } : {}),
                ...(preReset.configureAttempted ? { freshConfigureAttempted: true } : {}),
                ...(preReset.omittedModel ? { freshOmittedModel: preReset.omittedModel } : {}),
              }
            : eligibleOrigin,
          signal,
        );
        if (reused) {
          if (!isClosed() && !signal.aborted && reused.terminalId !== eligibleOrigin.terminalId) {
            if (!deps.claimPane?.(reused.terminalId)) {
              throw new Error(`This ${adapter.label} agent is already open in another conversation`);
            }
          }
          const seed = computeResetSeed({
            adapter,
            config,
            eligibleOrigin,
            requestedNativeDefaultModel: Boolean(requestedNativeDefaultModel),
            nativeDefaultSelectable: nativeDefaultSelectable ?? true,
            catalogModels: modelCache?.models ?? null,
          });
          if (reused.resolvedConfig) {
            session.config.seedResetConfig(
              {
                model: reused.resolvedConfig.model ?? null,
                thinkingOption: reused.resolvedConfig.thinkingOption ?? null,
                ...(seed?.mode ? { mode: seed.mode } : {}),
              },
              { authoritative: true },
            );
          } else if (seed) {
            session.config.seedResetConfig(seed);
          }
          return reused;
        }
        claims.get(session)?.();
        claims.delete(session);
      }
    }
    // A new pane: a model the user did not pick is left out when it cannot be asked for.
    const omit =
      carriedModel !== undefined &&
      config.model?.trim() === carriedModel &&
      isUnrequestableModel(adapter, carriedModel, modelCache?.models);
    const launched = await launch(omit ? { ...config, model: undefined } : config, signal);
    if (!isClosed() && !signal.aborted) claim(session, deps.socketPath, launched.terminalId);
    return omit ? { ...launched, omittedModel: carriedModel } : launched;
  };
}
