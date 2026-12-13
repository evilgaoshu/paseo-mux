import type { BackendMethod, BackendParams, BackendResults } from "./pane-backend.js";
import type { RequestOptions } from "./types.js";
import {
  AgentListResultSchema,
  IntegrationListResultSchema,
  PaneListResultSchema,
  PaneProcessIdentityResultSchema,
  PaneProcessInfoResultSchema,
  TabListResultSchema,
  WorkspaceListResultSchema,
  type AgentInfo,
  type AgentListResult,
  type IntegrationInfo,
  type PaneInfo,
  type PaneProcessInfo,
} from "./protocol.js";
import type { BackendMode } from "../../shared/settings.js";
import type { BackendKind } from "../../shared/rpc.js";
import { remoteHostOf } from "../../shared/remote.js";
import type { BackendSlot, PaneBackendClient } from "./composite.js";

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

export type ListMethod = "workspace.list" | "tab.list" | "pane.list" | "agent.list" | "integration.list";

const LIST_METHODS = new Set<BackendMethod>([
  "workspace.list",
  "tab.list",
  "pane.list",
  "agent.list",
  "integration.list",
]);

export function isListMethod(method: BackendMethod): method is ListMethod {
  return LIST_METHODS.has(method);
}

export interface CompositeListDeps {
  mode: BackendMode;
  herdrCore: PaneBackendClient | null;
  rex: PaneBackendClient | null;
  tmux: PaneBackendClient | null;
  everAvailable: Set<BackendKind>;
  enabledBackends: () => Array<{ kind: BackendSlot; client: PaneBackendClient }>;
}

/**
 * Fan out a list RPC across all enabled backends, track which backend slots succeeded,
 * and merge/deduplicate results with graceful partial availability.
 */
export async function requestCompositeListWithSources<M extends ListMethod>(
  deps: CompositeListDeps,
  method: M,
  params: BackendParams[M] | undefined,
  reqOptions?: RequestOptions,
): Promise<{ value: BackendResults[M]; succeededBackends: ReadonlySet<BackendSlot> }> {
  const { mode, herdrCore, rex, tmux, everAvailable, enabledBackends } = deps;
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

/**
 * A session validating a bound terminal passes `terminal_id` to `agent.list`. The owning backend is asked strictly, so
 * an outage there throws (a disconnect) instead of returning another backend's list and freezing the chat. A disabled
 * owner answers an empty list, which freezes the chat as before. Higher-priority backends are still merged in
 * (best effort) so a pane they already own is deduplicated away exactly as in the overview.
 */
export async function targetedCompositeAgentList(
  enabledBackends: () => Array<{ kind: BackendSlot; client: PaneBackendClient }>,
  owner: BackendSlot,
  params: BackendParams["agent.list"],
  reqOptions?: RequestOptions,
): Promise<AgentListResult> {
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
