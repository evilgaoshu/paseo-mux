import type {
  BackendCapabilities,
  BackendMethod,
  BackendParams,
  BackendRequestFn,
  BackendResults,
  GuardedSendKeysOptions,
  GuardedWriteCapability,
} from "./pane-backend.js";
import { BackendError, type BackendSubscription, type ReconnectOptions, type RequestOptions, type SubscriptionDescriptor } from "./types.js";
import {
  AgentListResultSchema,
  GuardedSendKeysResultSchema,
  IntegrationListResultSchema,
  PaneListResultSchema,
  PaneProcessIdentityResultSchema,
  PaneProcessInfoResultSchema,
  PingResultSchema,
  TabListResultSchema,
  WorkspaceListResultSchema,
  type AgentInfo,
  type AgentListResult,
  type GuardedSendKeysResult,
  type IntegrationInfo,
  type IntegrationListResult,
  type PaneInfo,
  type PaneProcessInfo,
  type PingResult,
} from "./protocol.js";
import type { BackendMode } from "../../shared/settings.js";
import type { BackendHealthReason, BackendKind, BackendsHealth } from "../../shared/rpc.js";
import { remoteHostOf } from "../../shared/remote.js";
import { mergeSubscriptions } from "./observer.js";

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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const INTEGRATION_RANK: Record<IntegrationInfo["state"], number> = {
  current: 3,
  outdated: 2,
  not_installed: 1,
  unknown: 0,
};

export function mergeIntegrations(lists: readonly IntegrationInfo[][]): IntegrationInfo[] {
  const byTarget = new Map<string, IntegrationInfo>();
  for (const list of lists) {
    for (const item of list) {
      const existing = byTarget.get(item.target);
      if (
        !existing ||
        INTEGRATION_RANK[item.state] > INTEGRATION_RANK[existing.state] ||
        (INTEGRATION_RANK[item.state] === INTEGRATION_RANK[existing.state] && item.available && !existing.available)
      ) {
        byTarget.set(item.target, item);
      }
    }
  }
  return [...byTarget.values()];
}

const PROC_PROBE_TIMEOUT_MS = 1500;

interface ProcessIdentity {
  remote: boolean;
  host: string | null;
  pid: number;
  instanceId: string | null;
  tty: string | null;
}

async function probeProcessIdentity(
  client: PaneBackendClient,
  paneId: string,
  options?: RequestOptions,
): Promise<ProcessIdentity | null> {
  const timeout = AbortSignal.timeout(PROC_PROBE_TIMEOUT_MS);
  const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  try {
    const reply = await client.request("pane.process_identity", { pane_id: paneId, cached: true }, { signal });
    const parsed = PaneProcessIdentityResultSchema.safeParse(reply);
    if (parsed.success) {
      const id = parsed.data;
      if (!id.pid) return null;
      return {
        remote: id.remote,
        host: id.host,
        pid: id.pid,
        instanceId: id.instanceId,
        tty: id.tty?.trim() || null,
      };
    }
  } catch {
    // Legacy/mock clients that do not implement `pane.process_identity` fall back to `pane.process_info`.
  }
  try {
    const reply = await client.request("pane.process_info", { pane_id: paneId, cached: true }, { signal });
    const info: PaneProcessInfo = PaneProcessInfoResultSchema.parse(reply).process_info;
    const pid = info.foreground_process_group_id ?? info.shell_pid;
    if (!pid) return null;
    const host = remoteHostOf(paneId);
    const tty = info.tty?.trim() || null;
    return { remote: host !== null, host, pid, instanceId: null, tty };
  } catch {
    return null;
  }
}

function sameProcessIdentity(a: ProcessIdentity, b: ProcessIdentity): boolean {
  if (a.remote !== b.remote) return false;
  if (a.host !== b.host) return false;
  if (a.pid !== b.pid) return false;
  if (a.instanceId !== null && b.instanceId !== null && a.instanceId !== b.instanceId) return false;
  return a.tty !== null && b.tty !== null && a.tty === b.tty;
}

/**
 * Merge panes/agents across backends in priority order (`herdr-core` > `rex` > `tmux`),
 * deduplicating items whose live process (`remote + host + pid + instanceId + non-null tty`)
 * is already owned by a higher-priority backend.
 */
async function mergeDeduplicatedItems<T extends { pane_id: string }>(
  groups: ReadonlyArray<{ client: PaneBackendClient; items: readonly T[] }>,
  options?: RequestOptions,
): Promise<T[]> {
  const nonEmpty = groups.filter((group) => group.items.length > 0);
  if (nonEmpty.length === 0) return [];
  if (nonEmpty.length === 1) return [...nonEmpty[0]!.items];

  const identities = await Promise.all(
    nonEmpty.map((group) =>
      Promise.all(group.items.map((item) => probeProcessIdentity(group.client, item.pane_id, options))),
    ),
  );

  const accepted: T[] = [];
  const claimed: ProcessIdentity[] = [];
  for (let g = 0; g < nonEmpty.length; g++) {
    const groupItems = nonEmpty[g]!.items;
    const groupIds = identities[g]!;
    for (let i = 0; i < groupItems.length; i++) {
      const id = groupIds[i];
      if (id && claimed.some((existing) => sameProcessIdentity(existing, id))) continue;
      accepted.push(groupItems[i]!);
      if (id) claimed.push(id);
    }
  }
  return accepted;
}

/** Default TTL (ms) for caching `CompositeBackendClient.checkHealth()` results. */
export const DEFAULT_HEALTH_CACHE_TTL_MS = 10_000;

export interface HealthCheckOptions extends RequestOptions {
  /** Bypass any cached health snapshot and force a fresh probe. */
  force?: boolean;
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

type ListMethod = "workspace.list" | "tab.list" | "pane.list" | "agent.list" | "integration.list";

const LIST_METHODS = new Set<BackendMethod>([
  "workspace.list",
  "tab.list",
  "pane.list",
  "agent.list",
  "integration.list",
]);

function isListMethod(method: BackendMethod): method is ListMethod {
  return LIST_METHODS.has(method);
}

type BackendSlot = "herdr-core" | "rex" | "tmux";

const NONE_CAPABILITIES: BackendCapabilities = {
  closePane: false,
  processIdentity: { local: false, remote: false },
  guardedWrite: "none",
  terminalAttach: false,
  ansiScreenRead: false,
  nativeInterrupt: false,
  liveSessionRef: false,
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
    liveSessionRef: slot === "rex" || (slot === "herdr-core" && (!paneId || remoteHostOf(paneId) === null)),
  };
}

/**
 * Multi-backend composite client running **herdr-core + Rex + tmux simultaneously** under
 * `backendMode: "auto"` (or restricted to `"herdr-core"` / `"rex"` / `"tmux"`).
 *
 * - List methods fan out to all enabled backends and merge results with graceful partial availability.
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
  const isConfigured = (kind: BackendKind): boolean => mode === kind || Boolean(options.configured?.[kind]);
  const probeFailureReason = (error: unknown): BackendHealthReason =>
    error instanceof BackendError && error.healthReason ? error.healthReason : "failed";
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
      nativeInterrupt: all.some((c) => Boolean(c.nativeInterrupt)),
      liveSessionRef: all.some((c) => Boolean(c.liveSessionRef)),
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

  async function requestListWithSources<M extends ListMethod>(
    method: M,
    params: BackendParams[M] | undefined,
    reqOptions?: RequestOptions,
  ): Promise<{ value: BackendResults[M]; succeededBackends: ReadonlySet<BackendSlot> }> {
    const enabled = enabledBackends();
    if (enabled.length === 0) throw new Error(`No terminal backends are configured for backendMode="${mode}"`);

    const settled = await Promise.allSettled(
      enabled.map((entry) => entry.client.request(method, params, reqOptions)),
    );
    const successes: Partial<Record<BackendSlot, BackendResults[M]>> = {};
    const succeededBackends = new Set<BackendSlot>();
    const errors: unknown[] = [];
    for (let i = 0; i < enabled.length; i++) {
      const result = settled[i]!;
      if (result.status === "fulfilled") {
        const kind = enabled[i]!.kind;
        successes[kind] = result.value;
        succeededBackends.add(kind);
        if (method !== "integration.list") {
          everAvailable.add(kind);
        }
      } else {
        errors.push(result.reason);
      }
    }
    if (succeededBackends.size === 0) {
      throw errors[0] ?? new Error(`${method} failed on all enabled backends`);
    }

    const merge = async (): Promise<BackendResults[ListMethod]> => {
      switch (method) {
        case "workspace.list": {
          const hcWs = successes["herdr-core"] ? WorkspaceListResultSchema.parse(successes["herdr-core"]).workspaces : [];
          const rexWs = successes.rex ? WorkspaceListResultSchema.parse(successes.rex).workspaces : [];
          const tmuxWs = successes.tmux ? WorkspaceListResultSchema.parse(successes.tmux).workspaces : [];
          let nextNum = hcWs.reduce((max, ws) => Math.max(max, ws.number), 0);
          const renumberedRex = rexWs.map((ws) => ({ ...ws, number: ++nextNum }));
          const renumberedTmux = tmuxWs.map((ws) => ({ ...ws, number: ++nextNum }));
          return { type: "workspace_list", workspaces: [...hcWs, ...renumberedRex, ...renumberedTmux] };
        }
        case "tab.list": {
          const hcTabs = successes["herdr-core"] ? TabListResultSchema.parse(successes["herdr-core"]).tabs : [];
          const rexTabs = successes.rex ? TabListResultSchema.parse(successes.rex).tabs : [];
          const tmuxTabs = successes.tmux ? TabListResultSchema.parse(successes.tmux).tabs : [];
          return { type: "tab_list", tabs: [...hcTabs, ...rexTabs, ...tmuxTabs] };
        }
        case "pane.list": {
          const groups: Array<{ client: PaneBackendClient; items: PaneInfo[] }> = [];
          if (herdrCore && successes["herdr-core"]) groups.push({ client: herdrCore, items: PaneListResultSchema.parse(successes["herdr-core"]).panes });
          if (rex && successes.rex) groups.push({ client: rex, items: PaneListResultSchema.parse(successes.rex).panes });
          if (tmux && successes.tmux) groups.push({ client: tmux, items: PaneListResultSchema.parse(successes.tmux).panes });
          return { type: "pane_list", panes: await mergeDeduplicatedItems(groups, reqOptions) };
        }
        case "agent.list": {
          const groups: Array<{ client: PaneBackendClient; items: AgentInfo[] }> = [];
          if (herdrCore && successes["herdr-core"]) groups.push({ client: herdrCore, items: AgentListResultSchema.parse(successes["herdr-core"]).agents });
          if (rex && successes.rex) groups.push({ client: rex, items: AgentListResultSchema.parse(successes.rex).agents });
          if (tmux && successes.tmux) groups.push({ client: tmux, items: AgentListResultSchema.parse(successes.tmux).agents });
          return { type: "agent_list", agents: await mergeDeduplicatedItems(groups, reqOptions) };
        }
        case "integration.list": {
          const lists: IntegrationInfo[][] = [];
          if (successes["herdr-core"]) lists.push(IntegrationListResultSchema.parse(successes["herdr-core"]).integrations);
          if (successes.rex) lists.push(IntegrationListResultSchema.parse(successes.rex).integrations);
          if (successes.tmux) lists.push(IntegrationListResultSchema.parse(successes.tmux).integrations);
          return { type: "integration_list", integrations: mergeIntegrations(lists) };
        }
      }
    };
    return { value: (await merge()) as BackendResults[M], succeededBackends };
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

  /**
   * A session validating a bound terminal passes `terminal_id` to `agent.list`. The owning backend is asked strictly, so
   * an outage there throws (a disconnect) instead of returning another backend's list and freezing the chat. A disabled
   * owner answers an empty list, which freezes the chat as before. Higher-priority backends are still merged in
   * (best effort) so a pane they already own is deduplicated away exactly as in the overview.
   */
  async function targetedAgentList(owner: BackendSlot, params: BackendParams["agent.list"], reqOptions?: RequestOptions): Promise<AgentListResult> {
    const enabled = enabledBackends();
    const index = enabled.findIndex((entry) => entry.kind === owner);
    if (index < 0) return { type: "agent_list", agents: [] };
    const ownerClient = enabled[index]!.client;
    const own = AgentListResultSchema.parse(await ownerClient.request("agent.list", params, reqOptions)).agents;
    const higher = enabled.slice(0, index);
    if (higher.length === 0) return { type: "agent_list", agents: own };
    const settled = await Promise.allSettled(higher.map((entry) => entry.client.request("agent.list", {}, reqOptions)));
    const groups: Array<{ client: PaneBackendClient; items: AgentInfo[] }> = [];
    settled.forEach((result, i) => {
      if (result.status !== "fulfilled") return;
      const parsed = AgentListResultSchema.safeParse(result.value);
      if (parsed.success) groups.push({ client: higher[i]!.client, items: parsed.data.agents });
    });
    groups.push({ client: ownerClient, items: own });
    return { type: "agent_list", agents: await mergeDeduplicatedItems(groups, reqOptions) };
  }

  async function request<M extends BackendMethod>(
    method: M,
    params?: BackendParams[M],
    reqOptions?: RequestOptions,
  ): Promise<BackendResults[M]> {
    if (method === "ping") return (await ping(reqOptions)) as BackendResults[M];
    const rawParams = params as Record<string, unknown> | undefined;
    if (rawParams && "backend" in rawParams && rawParams.backend !== undefined) {
      const targetBackend = rawParams.backend;
      if (targetBackend !== "herdr-core" && targetBackend !== "rex" && targetBackend !== "tmux") {
        throw new Error(`Unknown terminal backend: ${String(targetBackend)}`);
      }
      if (method === "workspace.create" || method === "pane.list") {
        const { backend: _stripped, ...rest } = rawParams;
        return requireBackend(targetBackend).request(method, rest as BackendParams[M], reqOptions);
      }
    }
    const ids = targetIdsOf(rawParams);
    if (method === "agent.list" && ids.length > 0) {
      const owner: BackendSlot | null = ids.some(isHerdrCoreBackendId) ? "herdr-core"
        : ids.some(isRexBackendId) ? "rex"
        : ids.some(isTmuxBackendId) ? "tmux"
        : null;
      if (owner) return (await targetedAgentList(owner, params as BackendParams["agent.list"], reqOptions)) as BackendResults[M];
    }
    if (isListMethod(method)) {
      return (await requestList(method, params as BackendParams[typeof method] | undefined, reqOptions)) as BackendResults[M];
    }

    if (ids.some(isHerdrCoreBackendId)) {
      return requireBackend("herdr-core").request(method, params, reqOptions);
    }
    if (ids.some(isRexBackendId)) {
      return requireBackend("rex").request(method, params, reqOptions);
    }
    if (ids.some(isTmuxBackendId)) {
      return requireBackend("tmux").request(method, params, reqOptions);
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

  const healthCacheTtlMs = Math.max(0, options.healthCacheTtlMs ?? DEFAULT_HEALTH_CACHE_TTL_MS);
  const now = options.now ?? Date.now;
  let cachedHealth: { value: BackendsHealth; at: number } | null = null;
  let cachedHealthSeq = 0;
  let healthProbeSeq = 0;
  let healthInFlight: Promise<BackendsHealth> | null = null;

  async function probeHealth(reqOptions?: RequestOptions): Promise<BackendsHealth> {
    const probeHerdrCore = async (): Promise<NonNullable<BackendsHealth["herdrCore"]>> => {
      if (!herdrCore) return { enabled: false, available: false, version: null, terminals: 0, error: null };
      try {
        const pong = await herdrCore.ping(reqOptions);
        everAvailable.add("herdr-core");
        const caps = pong.capabilities as Record<string, unknown> | undefined;
        const version = (typeof caps?.herdrCoreVersion === "string" && caps.herdrCoreVersion.trim())
          ? caps.herdrCoreVersion.trim()
          : (typeof caps?.hcVersion === "string" && caps.hcVersion.trim())
            ? caps.hcVersion.trim()
            : pong.version;
        let terminals: number;
        let remoteTerminals: number | undefined;
        if (typeof caps?.remoteTerminals === "number" && Number.isFinite(caps.remoteTerminals) && caps.remoteTerminals >= 0) {
          remoteTerminals = Math.floor(caps.remoteTerminals);
        }
        if (typeof caps?.liveTerminals === "number" && Number.isFinite(caps.liveTerminals)) {
          terminals = caps.liveTerminals;
        } else if (typeof caps?.terminals === "number" && Number.isFinite(caps.terminals)) {
          terminals = caps.terminals;
        } else {
          try {
            const panes = PaneListResultSchema.parse(await herdrCore.request("pane.list", {}, reqOptions));
            let localCount = 0;
            let remoteCount = 0;
            for (const pane of panes.panes) {
              if (remoteHostOf(pane.pane_id) !== null) remoteCount += 1;
              else localCount += 1;
            }
            terminals = localCount;
            if (remoteTerminals === undefined) remoteTerminals = remoteCount;
          } catch {
            terminals = 0;
          }
        }
        return {
          enabled: true,
          available: true,
          reason: "ready",
          configured: isConfigured("herdr-core"),
          wasAvailable: true,
          version,
          terminals,
          ...(remoteTerminals !== undefined ? { remoteTerminals } : {}),
          error: null,
        };
      } catch (error) {
        return {
          enabled: true,
          available: false,
          reason: probeFailureReason(error),
          configured: isConfigured("herdr-core"),
          wasAvailable: everAvailable.has("herdr-core"),
          version: null,
          terminals: 0,
          error: errorMessage(error),
        };
      }
    };

    const probeRex = async (): Promise<NonNullable<BackendsHealth["rex"]>> => {
      if (!rex) return { enabled: false, available: false, version: null, sessions: 0, error: null };
      try {
        const pong = await rex.ping(reqOptions);
        everAvailable.add("rex");
        const caps = pong.capabilities as Record<string, unknown> | undefined;
        const version = typeof caps?.rexVersion === "string" && caps.rexVersion.trim()
          ? caps.rexVersion.trim()
          : pong.version;
        let sessions: number;
        let remoteSessions: number | undefined;
        if (typeof caps?.remoteSessions === "number" && Number.isFinite(caps.remoteSessions) && caps.remoteSessions >= 0) {
          remoteSessions = Math.floor(caps.remoteSessions);
        }
        if (typeof caps?.sessions === "number" && Number.isFinite(caps.sessions)) {
          sessions = caps.sessions;
        } else {
          try {
            const ws = WorkspaceListResultSchema.parse(await rex.request("workspace.list", {}, reqOptions));
            let localCount = 0;
            let remoteCount = 0;
            for (const workspace of ws.workspaces) {
              if (remoteHostOf(workspace.workspace_id) !== null) remoteCount += 1;
              else localCount += 1;
            }
            sessions = localCount;
            if (remoteSessions === undefined && remoteCount > 0) remoteSessions = remoteCount;
          } catch {
            sessions = 0;
          }
        }
        return {
          enabled: true,
          available: true,
          reason: "ready",
          configured: isConfigured("rex"),
          wasAvailable: true,
          version,
          sessions,
          ...(remoteSessions !== undefined ? { remoteSessions } : {}),
          error: null,
        };
      } catch (error) {
        return {
          enabled: true,
          available: false,
          reason: probeFailureReason(error),
          configured: isConfigured("rex"),
          wasAvailable: everAvailable.has("rex"),
          version: null,
          sessions: 0,
          error: errorMessage(error),
        };
      }
    };

    const probeTmux = async (): Promise<BackendsHealth["tmux"]> => {
      if (!tmux) return { enabled: false, available: false, version: null, sessions: 0, error: null };
      try {
        const pong = await tmux.ping(reqOptions);
        everAvailable.add("tmux");
        const caps = pong.capabilities as Record<string, unknown> | undefined;
        const version = typeof caps?.tmuxVersion === "string" && caps.tmuxVersion.trim()
          ? caps.tmuxVersion.trim()
          : pong.version;
        let sessions: number;
        if (typeof caps?.sessions === "number" && Number.isFinite(caps.sessions)) {
          sessions = caps.sessions;
        } else {
          try {
            const ws = WorkspaceListResultSchema.parse(await tmux.request("workspace.list", {}, reqOptions));
            sessions = ws.workspaces.length;
          } catch {
            sessions = 0;
          }
        }
        return {
          enabled: true,
          available: true,
          reason: "ready",
          configured: isConfigured("tmux"),
          wasAvailable: true,
          version,
          sessions,
          error: null,
        };
      } catch (error) {
        return {
          enabled: true,
          available: false,
          reason: probeFailureReason(error),
          configured: isConfigured("tmux"),
          wasAvailable: everAvailable.has("tmux"),
          version: null,
          sessions: 0,
          error: errorMessage(error),
        };
      }
    };

    const [herdrCoreHealth, rexHealth, tmuxHealth] = await Promise.all([probeHerdrCore(), probeRex(), probeTmux()]);
    return {
      mode,
      herdrCore: herdrCoreHealth,
      ...(options.rex !== undefined ? { rex: rexHealth } : {}),
      tmux: tmuxHealth,
    };
  }

  async function checkHealth(reqOptions?: HealthCheckOptions): Promise<BackendsHealth> {
    const force = Boolean(reqOptions?.force);
    if (!force && healthCacheTtlMs > 0 && cachedHealth) {
      const age = now() - cachedHealth.at;
      if (age >= 0 && age < healthCacheTtlMs) return cachedHealth.value;
    }
    const useSharedInFlight = !force && !reqOptions?.signal && healthCacheTtlMs > 0;
    if (useSharedInFlight && healthInFlight) {
      return healthInFlight;
    }
    const seq = ++healthProbeSeq;
    const run = probeHealth(reqOptions).then((result) => {
      if (healthCacheTtlMs > 0 && !reqOptions?.signal?.aborted && seq >= cachedHealthSeq) {
        cachedHealthSeq = seq;
        cachedHealth = { value: result, at: now() };
      }
      return result;
    });
    if (useSharedInFlight) {
      healthInFlight = run;
      try {
        return await run;
      } finally {
        if (healthInFlight === run) healthInFlight = null;
      }
    }
    return run;
  }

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
