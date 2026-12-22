import type {
  BackendCapabilities,
  BackendMethod,
  BackendParams,
  BackendRequestFn,
  BackendResults,
  GuardedSendKeysOptions,
  GuardedWriteCapability,
} from "./pane-backend.js";
import type { BackendSubscription, ReconnectOptions, RequestOptions, SubscriptionDescriptor } from "./types.js";
import {
  GuardedSendKeysResultSchema,
  IntegrationListResultSchema,
  PaneListResultSchema,
  PingResultSchema,
  type AgentInfo,
  type GuardedSendKeysResult,
  type IntegrationListResult,
  type PaneInfo,
  type PingResult,
} from "./protocol.js";
import type { BackendMode } from "../../shared/settings.js";
import type { BackendKind, BackendsHealth } from "../../shared/rpc.js";
import { remoteHostOf } from "../../shared/remote.js";
import { mergeSubscriptions } from "./observer.js";
import { createCompositeHealthChecker, type HealthCheckOptions } from "./composite-health.js";
import {
  isListMethod,
  requestCompositeListWithSources,
  targetedCompositeAgentList,
  type ListMethod,
} from "./composite-merge.js";

export type { HealthCheckOptions };

/**
 * Common structural client contract implemented by `HerdrCoreClient`, `RexClient`, and `TmuxClient`.
 */
export interface PaneBackendClient {
  capabilities?(paneId?: string): BackendCapabilities;
  guardedSendKeys?(
    paneId: string,
    expectedScreenHash: string,
    keys: readonly string[],
    options?: GuardedSendKeysOptions,
  ): Promise<GuardedSendKeysResult>;
  request: BackendRequestFn;
  ping(options?: RequestOptions): Promise<PingResult>;
  integrationList(options?: RequestOptions): Promise<IntegrationListResult>;
  subscribe(
    subscriptions: SubscriptionDescriptor[],
    options?: { signal?: AbortSignal },
  ): BackendSubscription;
  dispose?(): void;
}

export const HC_ID_PREFIX = "hc:";
export const REX_ID_PREFIX = "rex:";
export const TMUX_ID_PREFIX = "tmux:";

/** True when a workspace, tab, pane, or terminal identifier belongs to the `herdr-core` (`hc`) backend. */
export function isHerdrCoreBackendId(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(HC_ID_PREFIX);
}

/** True when a workspace, tab, pane, or terminal identifier belongs to the `rex` backend. */
export function isRexBackendId(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(REX_ID_PREFIX);
}

/** True when a workspace, tab, pane, or terminal identifier belongs to the `tmux` backend. */
export function isTmuxBackendId(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(TMUX_ID_PREFIX);
}

/** Return the owning backend kind for a prefixed workspace/tab/pane/terminal ID, or null if unprefixed. */
export function backendKindOfBackendId(value: unknown): BackendKind | null {
  if (isHerdrCoreBackendId(value)) return "herdr-core";
  if (isRexBackendId(value)) return "rex";
  if (isTmuxBackendId(value)) return "tmux";
  return null;
}

/** Type guard for a {@link CompositeBackendClient} (exposes cached `checkHealth()` and `mode`). */
export function isCompositeBackendClient(client: PaneBackendClient): client is CompositeBackendClient {
  return typeof (client as Partial<CompositeBackendClient>).checkHealth === "function";
}

/** Normalize 2-segment versions (e.g. `tmux` `"3.4"` -> `"3.4.0"`) so `parseVersion` accepts them cleanly. */
function normalizeVersion(version: string): string {
  if (/^\d+\.\d+\.\d+/.test(version)) return version;
  const twoPart = /^(\d+)\.(\d+)(.*)$/.exec(version.trim());
  return twoPart ? `${twoPart[1]}.${twoPart[2]}.0${twoPart[3] ?? ""}` : version;
}

/** Extract any backend-identifying ID from RPC params (`pane_id`, `terminal_id`, `workspace_id`, `tab_id`, `target`). */
function targetIdsOf(params: Record<string, unknown> | undefined): string[] {
  if (!params) return [];
  const ids: string[] = [];
  for (const key of ["pane_id", "terminal_id", "workspace_id", "tab_id", "target"] as const) {
    const value = params[key];
    if (typeof value === "string" && value.length > 0) ids.push(value);
  }
  return ids;
}

/** Resolve the single owning backend slot for prefixed IDs in RPC params, throwing on conflicting prefixes. */
function ownerOfTargetIds(ids: readonly string[]): BackendSlot | null {
  let owner: BackendSlot | null = null;
  for (const id of ids) {
    const kind = backendKindOfBackendId(id);
    if (!kind) continue;
    if (owner !== null && owner !== kind) {
      throw new Error(`Conflicting backend prefixes in request parameters: ${owner} vs ${kind}`);
    }
    owner = kind;
  }
  return owner;
}

/** Validate and extract an explicit `backend` selector from RPC params, if provided. */
function explicitBackendOf(rawParams: Record<string, unknown> | undefined): BackendSlot | null {
  if (!rawParams || !("backend" in rawParams) || rawParams.backend === undefined) return null;
  const targetBackend = rawParams.backend;
  if (targetBackend !== "herdr-core" && targetBackend !== "rex" && targetBackend !== "tmux") {
    throw new Error(`Unknown terminal backend: ${String(targetBackend)}`);
  }
  return targetBackend;
}

export interface CompositeBackendOptions {
  mode: BackendMode;
  herdrCore?: PaneBackendClient | null;
  rex?: PaneBackendClient | null;
  tmux?: PaneBackendClient | null;
  /** Per-backend explicit configuration hints surfaced on health probes (`configured`). */
  configured?: Partial<Record<BackendKind, boolean>>;
  /** Shared set tracking backends reachable at least once during the current plugin run (`wasAvailable`). */
  everAvailable?: Set<BackendKind>;
  /** TTL in ms for caching `checkHealth()` results. Defaults to 10s; `0` disables caching. */
  healthCacheTtlMs?: number;
  /** Clock in ms (for tests). Defaults to `Date.now`. */
  now?: () => number;
}

export interface CompositeBackendClient extends PaneBackendClient {
  readonly mode: BackendMode;
  readonly herdrCoreEnabled: boolean;
  readonly rexEnabled: boolean;
  readonly tmuxEnabled: boolean;
  capabilities(paneId?: string): BackendCapabilities;
  guardedSendKeys(
    paneId: string,
    expectedScreenHash: string,
    keys: readonly string[],
    options?: GuardedSendKeysOptions,
  ): Promise<GuardedSendKeysResult>;
  checkHealth(options?: HealthCheckOptions): Promise<BackendsHealth>;
  /**
   * List agents across all enabled backends, along with the exact backend slots whose `agent.list`
   * request succeeded in this call (unlike cached `checkHealth()`).
   */
  listAgentsWithSources(
    params?: BackendParams["agent.list"],
    reqOptions?: RequestOptions,
  ): Promise<{ agents: AgentInfo[]; succeededBackends: ReadonlySet<BackendSlot> }>;
  /** List panes across all enabled backends, with the backend slots whose `pane.list` request succeeded in this call. */
  listPanesWithSources(
    params?: BackendParams["pane.list"],
    reqOptions?: RequestOptions,
  ): Promise<{ panes: PaneInfo[]; succeededBackends: ReadonlySet<BackendSlot> }>;
}

export type BackendSlot = "herdr-core" | "rex" | "tmux";

const NONE_CAPABILITIES: BackendCapabilities = {
  closePane: false,
  processIdentity: { local: false, remote: false },
  guardedWrite: "none",
  terminalAttach: false,
  ansiScreenRead: false,
  nativeInterrupt: false,
  resetTerminal: false,
  liveSessionRef: false,
  requireRecognisedInputBox: false,
};

const GUARDED_WRITE_RANK: Record<GuardedWriteCapability, number> = {
  none: 0,
  "best-effort": 1,
  atomic: 2,
};

function defaultCapabilitiesForSlot(slot: BackendSlot, paneId?: string): BackendCapabilities {
  return {
    closePane: true,
    processIdentity: { local: true, remote: false },
    guardedWrite: "best-effort",
    terminalAttach: slot !== "rex",
    ansiScreenRead: slot !== "herdr-core",
    nativeInterrupt: slot === "herdr-core",
    resetTerminal: slot === "rex",
    liveSessionRef: slot === "herdr-core" && (!paneId || remoteHostOf(paneId) === null),
    requireRecognisedInputBox: slot === "herdr-core",
  };
}

/**
 * Multi-backend composite client running **herdr-core + Rex + tmux simultaneously** under
 * `backendMode: "auto"` (or restricted to `"herdr-core"` / `"rex"` / `"tmux"`).
 *
 * - Unscoped list methods fan out to all enabled backends and merge results with graceful partial
 *   availability; prefixed `tab.list` / `pane.list` route strictly to the owning backend, and
 *   prefixed `agent.list` queries the owning backend strictly with higher-priority dedup.
 * - Duplicate live processes (`host + pid + non-null tty`) deduplicate with priority
 *   `herdr-core` > `rex` > `tmux`.
 * - Targeted methods route by ID prefix (`hc:` -> herdr-core, `rex:` -> Rex, `tmux:` -> tmux).
 * - Unscoped creation (`workspace.create`, unscoped `tab.create` / `agent.start`) prefers enabled
 *   backends with `terminalAttach` capability first, falling back to unattachable backends only
 *   when no attachable backend succeeds (`herdr-core` -> `tmux` -> `rex` in `auto` mode).
 */
export function createCompositeBackend(options: CompositeBackendOptions): CompositeBackendClient {
  const mode = options.mode;
  const everAvailable = options.everAvailable ?? new Set<BackendKind>();
  const herdrCore = mode === "auto" || mode === "herdr-core" ? (options.herdrCore ?? null) : null;
  const rex = mode === "auto" || mode === "rex" ? (options.rex ?? null) : null;
  const tmux = mode === "auto" || mode === "tmux" ? (options.tmux ?? null) : null;
  const herdrCoreEnabled = herdrCore !== null;
  const rexEnabled = rex !== null;
  const tmuxEnabled = tmux !== null;

  const enabledBackends = (): Array<{ kind: BackendSlot; client: PaneBackendClient }> => {
    const out: Array<{ kind: BackendSlot; client: PaneBackendClient }> = [];
    if (herdrCore) out.push({ kind: "herdr-core", client: herdrCore });
    if (rex) out.push({ kind: "rex", client: rex });
    if (tmux) out.push({ kind: "tmux", client: tmux });
    return out;
  };

  const requireBackend = (which: BackendSlot): PaneBackendClient => {
    const client = which === "herdr-core" ? herdrCore : which === "rex" ? rex : tmux;
    if (!client) {
      throw new Error(`The ${which} backend is disabled under backendMode="${mode}"`);
    }
    return client;
  };

  const resolveClientCaps = (
    slot: BackendSlot,
    client: PaneBackendClient | null,
    paneId?: string,
  ): BackendCapabilities => {
    if (!client) return NONE_CAPABILITIES;
    return client.capabilities ? client.capabilities(paneId) : defaultCapabilitiesForSlot(slot, paneId);
  };

  function capabilities(paneId?: string): BackendCapabilities {
    if (paneId) {
      if (isHerdrCoreBackendId(paneId)) return resolveClientCaps("herdr-core", herdrCore, paneId);
      if (isRexBackendId(paneId)) return resolveClientCaps("rex", rex, paneId);
      if (isTmuxBackendId(paneId)) return resolveClientCaps("tmux", tmux, paneId);
      const first = enabledBackends()[0];
      return first ? resolveClientCaps(first.kind, first.client, paneId) : NONE_CAPABILITIES;
    }
    const enabled = enabledBackends();
    if (enabled.length === 0) return NONE_CAPABILITIES;
    const all = enabled.map((entry) => resolveClientCaps(entry.kind, entry.client));
    let guardedWrite: GuardedWriteCapability = "none";
    for (const caps of all) {
      if (GUARDED_WRITE_RANK[caps.guardedWrite] > GUARDED_WRITE_RANK[guardedWrite]) {
        guardedWrite = caps.guardedWrite;
      }
    }
    return {
      closePane: all.some((c) => c.closePane),
      processIdentity: {
        local: all.some((c) => c.processIdentity.local),
        remote: all.some((c) => c.processIdentity.remote),
      },
      guardedWrite,
      terminalAttach: all.some((c) => c.terminalAttach),
      ansiScreenRead: all.some((c) => c.ansiScreenRead),
      styledObservation: all.some((c) => Boolean(c.styledObservation)),
      nativeInterrupt: all.some((c) => Boolean(c.nativeInterrupt)),
      resetTerminal: all.some((c) => Boolean(c.resetTerminal)),
      liveSessionRef: all.some((c) => Boolean(c.liveSessionRef)),
      requireRecognisedInputBox: all.some((c) => Boolean(c.requireRecognisedInputBox)),
    };
  }

  async function guardedSendKeys(
    paneId: string,
    expectedScreenHash: string,
    keys: readonly string[],
    guardOptions?: GuardedSendKeysOptions,
  ): Promise<GuardedSendKeysResult> {
    let owner: PaneBackendClient;
    if (isHerdrCoreBackendId(paneId)) owner = requireBackend("herdr-core");
    else if (isRexBackendId(paneId)) owner = requireBackend("rex");
    else if (isTmuxBackendId(paneId)) owner = requireBackend("tmux");
    else {
      const first = enabledBackends()[0];
      if (!first) throw new Error(`No terminal backends are configured for backendMode="${mode}"`);
      owner = first.client;
    }
    if (owner.guardedSendKeys) {
      return owner.guardedSendKeys(paneId, expectedScreenHash, keys, guardOptions);
    }
    const reqParams: BackendParams["pane.guarded_send_keys"] = {
      pane_id: paneId,
      keys: [...keys],
      expected_screen_hash: expectedScreenHash,
      ...(guardOptions?.expectedPid !== undefined ? { expected_pid: guardOptions.expectedPid } : {}),
      ...(guardOptions?.screen
        ? {
            screen: {
              ...(guardOptions.screen.source !== undefined ? { source: guardOptions.screen.source } : {}),
              ...(guardOptions.screen.lines !== undefined ? { lines: guardOptions.screen.lines } : {}),
              strip_ansi: guardOptions.screen.stripAnsi,
            },
          }
        : {}),
      ...(guardOptions?.screenHashMode !== undefined ? { screen_hash_mode: guardOptions.screenHashMode } : {}),
      ...(guardOptions?.markPromptSubmitted === true ? { mark_prompt_submitted: true } : {}),
    };
    const raw = await owner.request(
      "pane.guarded_send_keys",
      reqParams,
      guardOptions?.signal ? { signal: guardOptions.signal } : undefined,
    );
    return GuardedSendKeysResultSchema.parse(raw);
  }

  const listDeps = { mode, herdrCore, rex, tmux, everAvailable, enabledBackends };

  function requestListWithSources<M extends ListMethod>(
    method: M,
    params: BackendParams[M] | undefined,
    reqOptions?: RequestOptions,
  ): Promise<{ value: BackendResults[M]; succeededBackends: ReadonlySet<BackendSlot> }> {
    return requestCompositeListWithSources(listDeps, method, params, reqOptions);
  }

  async function requestList<M extends ListMethod>(
    method: M,
    params: BackendParams[M] | undefined,
    reqOptions?: RequestOptions,
  ): Promise<BackendResults[M]> {
    return (await requestListWithSources(method, params, reqOptions)).value;
  }

  async function listAgentsWithSources(
    params?: BackendParams["agent.list"],
    reqOptions?: RequestOptions,
  ): Promise<{ agents: AgentInfo[]; succeededBackends: ReadonlySet<BackendSlot> }> {
    const { value, succeededBackends } = await requestListWithSources("agent.list", params, reqOptions);
    return { agents: value.agents, succeededBackends };
  }

  async function listPanesWithSources(
    params?: BackendParams["pane.list"],
    reqOptions?: RequestOptions,
  ): Promise<{ panes: PaneInfo[]; succeededBackends: ReadonlySet<BackendSlot> }> {
    const rawParams = params as Record<string, unknown> | undefined;
    const idOwner = ownerOfTargetIds(targetIdsOf(rawParams));
    const explicitBackend = explicitBackendOf(rawParams);
    if (explicitBackend && idOwner !== null && idOwner !== explicitBackend) {
      throw new Error(`Target ID belongs to ${idOwner}, which conflicts with requested backend ${explicitBackend}`);
    }
    const owner = explicitBackend ?? idOwner;
    if (owner) {
      let forwardParams = params;
      if (explicitBackend && rawParams) {
        const { backend: _stripped, ...rest } = rawParams;
        forwardParams = rest as BackendParams["pane.list"];
      }
      const parsed = PaneListResultSchema.parse(
        await requireBackend(owner).request("pane.list", forwardParams, reqOptions),
      );
      everAvailable.add(owner);
      return { panes: parsed.panes, succeededBackends: new Set<BackendSlot>([owner]) };
    }
    const { value, succeededBackends } = await requestListWithSources("pane.list", params, reqOptions);
    return { panes: value.panes, succeededBackends };
  }

  async function ping(reqOptions?: RequestOptions): Promise<PingResult> {
    const enabled = enabledBackends();
    if (enabled.length === 0) throw new Error(`No terminal backends are configured for backendMode="${mode}"`);
    const settled = await Promise.allSettled(enabled.map((entry) => entry.client.ping(reqOptions)));
    const fulfilled: Array<{ kind: BackendSlot; value: PingResult }> = [];
    for (let i = 0; i < enabled.length; i++) {
      const res = settled[i]!;
      if (res.status === "fulfilled") {
        everAvailable.add(enabled[i]!.kind);
        fulfilled.push({ kind: enabled[i]!.kind, value: res.value });
      }
    }
    if (fulfilled.length > 0) {
      const primary = fulfilled[0]!;
      const existingCaps =
        primary.value.capabilities && typeof primary.value.capabilities === "object"
          ? (primary.value.capabilities as Record<string, unknown>)
          : {};
      return PingResultSchema.parse({
        ...primary.value,
        version: normalizeVersion(primary.value.version),
        capabilities: {
          ...existingCaps,
          backend: typeof existingCaps.backend === "string" ? existingCaps.backend : primary.kind,
          availableBackends: fulfilled.map((entry) => entry.kind),
        },
      });
    }
    const firstRejected = settled.find((res): res is PromiseRejectedResult => res.status === "rejected");
    throw firstRejected?.reason ?? new Error("All enabled backends failed ping");
  }

  async function tryInOrder<M extends BackendMethod>(
    clients: readonly PaneBackendClient[],
    method: M,
    params: BackendParams[M] | undefined,
    reqOptions?: RequestOptions,
  ): Promise<BackendResults[M]> {
    let firstError: unknown;
    for (const client of clients) {
      try {
        return await client.request(method, params, reqOptions);
      } catch (error) {
        if (firstError === undefined) firstError = error;
      }
    }
    throw firstError ?? new Error(`No terminal backends are configured for backendMode="${mode}"`);
  }

  async function request<M extends BackendMethod>(
    method: M,
    params?: BackendParams[M],
    reqOptions?: RequestOptions,
  ): Promise<BackendResults[M]> {
    if (method === "ping") return (await ping(reqOptions)) as BackendResults[M];
    const rawParams = params as Record<string, unknown> | undefined;
    const ids = targetIdsOf(rawParams);
    const idOwner = ownerOfTargetIds(ids);
    const explicitBackend = explicitBackendOf(rawParams);
    if (explicitBackend) {
      if (idOwner !== null && idOwner !== explicitBackend) {
        throw new Error(`Target ID belongs to ${idOwner}, which conflicts with requested backend ${explicitBackend}`);
      }
      if (method === "workspace.create" || method === "pane.list") {
        const { backend: _stripped, ...rest } = rawParams!;
        return requireBackend(explicitBackend).request(method, rest as BackendParams[M], reqOptions);
      }
    }
    if (method === "agent.list" && idOwner) {
      return (await targetedCompositeAgentList(enabledBackends, idOwner, params as BackendParams["agent.list"], reqOptions)) as BackendResults[M];
    }
    if (idOwner) {
      return requireBackend(idOwner).request(method, params, reqOptions);
    }
    if (isListMethod(method)) {
      return (await requestList(method, params as BackendParams[typeof method] | undefined, reqOptions)) as BackendResults[M];
    }

    const enabled = enabledBackends();
    const ordered = enabled.map((entry) => entry.client);
    if (ids.length > 0) {
      if (method === "agent.get" && ordered.length > 1) {
        return tryInOrder(ordered, method, params, reqOptions);
      }
      if (ordered.length > 0) return ordered[0]!.request(method, params, reqOptions);
      throw new Error(`No terminal backends are configured for backendMode="${mode}"`);
    }

    // Unscoped creation (`workspace.create`, unscoped `tab.create` / `agent.start`): prefer
    // backends whose capabilities declare interactive CLI attach (`terminalAttach`) before
    // unattachable backends, preserving relative order within each tier.
    const attachable: PaneBackendClient[] = [];
    const unattachable: PaneBackendClient[] = [];
    for (const entry of enabled) {
      if (resolveClientCaps(entry.kind, entry.client).terminalAttach) {
        attachable.push(entry.client);
      } else {
        unattachable.push(entry.client);
      }
    }
    return tryInOrder([...attachable, ...unattachable], method, params, reqOptions);
  }

  function integrationList(reqOptions?: RequestOptions): Promise<IntegrationListResult> {
    return request("integration.list", {}, reqOptions).then((result) => IntegrationListResultSchema.parse(result));
  }

  function subscribe(
    subscriptions: SubscriptionDescriptor[],
    subOptions?: { signal?: AbortSignal; reconnect?: ReconnectOptions },
  ): BackendSubscription {
    const targeted = new Set<BackendSlot>();
    for (const sub of subscriptions) {
      const targetId =
        typeof sub.pane_id === "string"
          ? sub.pane_id
          : typeof sub.workspace_id === "string"
            ? sub.workspace_id
            : null;
      if (!targetId) continue;
      if (isHerdrCoreBackendId(targetId)) targeted.add("herdr-core");
      else if (isRexBackendId(targetId)) targeted.add("rex");
      else if (isTmuxBackendId(targetId)) targeted.add("tmux");
    }
    const hcSubs: SubscriptionDescriptor[] = [];
    const rexSubs: SubscriptionDescriptor[] = [];
    const tmuxSubs: SubscriptionDescriptor[] = [];
    for (const sub of subscriptions) {
      const targetId =
        typeof sub.pane_id === "string"
          ? sub.pane_id
          : typeof sub.workspace_id === "string"
            ? sub.workspace_id
            : null;
      if (targetId) {
        if (isHerdrCoreBackendId(targetId)) hcSubs.push(sub);
        else if (isRexBackendId(targetId)) rexSubs.push(sub);
        else if (isTmuxBackendId(targetId)) tmuxSubs.push(sub);
      } else {
        // When the subscription targets specific backend pane(s), scope unscoped lifecycle events
        // (`pane.updated`, `pane.moved`, `pane.agent_detected`) to those backend(s) only so an
        // unrelated backend's reconnect flap cannot bleed `observer.disconnected` / `observer.resync`
        // into this session. Truly global subscriptions (`targeted.size === 0`) fan out to all backends.
        if (targeted.size === 0 || targeted.has("herdr-core")) hcSubs.push(sub);
        if (targeted.size === 0 || targeted.has("rex")) rexSubs.push(sub);
        if (targeted.size === 0 || targeted.has("tmux")) tmuxSubs.push(sub);
      }
    }
    const streams: BackendSubscription[] = [];
    const signalOpts = subOptions?.signal ? { signal: subOptions.signal } : undefined;
    if (herdrCore && hcSubs.length > 0) streams.push(herdrCore.subscribe(hcSubs, signalOpts));
    if (rex && rexSubs.length > 0) streams.push(rex.subscribe(rexSubs, signalOpts));
    if (tmux && tmuxSubs.length > 0) streams.push(tmux.subscribe(tmuxSubs, signalOpts));
    return mergeSubscriptions(streams, subOptions?.signal);
  }

  const checkHealth = createCompositeHealthChecker({
    mode,
    herdrCore,
    rex,
    tmux,
    includeRex: options.rex !== undefined,
    configured: options.configured,
    everAvailable,
    healthCacheTtlMs: options.healthCacheTtlMs,
    now: options.now,
  });

  return {
    mode,
    herdrCoreEnabled,
    rexEnabled,
    tmuxEnabled,
    capabilities,
    guardedSendKeys,
    request,
    ping,
    integrationList,
    subscribe,
    checkHealth,
    listAgentsWithSources,
    listPanesWithSources,
  };
}
