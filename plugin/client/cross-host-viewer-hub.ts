import type { PluginSubscribeOptions, PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import type { RemoteHostAliases } from "../shared/remote.js";
import type { BackendKind } from "../shared/rpc.js";

const CROSS_HOST_VIEWER_HUB_KEY = Symbol.for("paseo-mux.cross-host-viewer.v1");

export interface CrossHostPaneSeenInput {
  readonly terminalId: string;
  readonly viewing: boolean;
  readonly viewerId: string;
  readonly seq: number;
  readonly settled?: boolean;
}

export type CrossHostPaneSeenSender = (input: CrossHostPaneSeenInput) => Promise<unknown> | unknown;

export interface CrossHostPaneViewingSubInput {
  readonly terminalId: string;
  readonly settled?: boolean;
  readonly clientId?: string;
}

export type CrossHostPaneViewingSubscriber = (
  input: CrossHostPaneViewingSubInput,
  onEvent: (event: { cleared: boolean }) => void,
  options?: PluginSubscribeOptions,
) => PluginSubscriptionHandle;

export type CrossHostAliasesReader = () => Promise<RemoteHostAliases | null>;

export interface CrossHostActiveView {
  readonly key: string;
  readonly sourceInstanceId: string;
  readonly hostId: string;
  readonly hostLabel: string | null;
  readonly agentId: string;
  readonly localTerminalId: string | null;
  readonly viewerId: string;
  readonly settled: boolean;
  readonly subscriptionBacked?: boolean;
}

export interface PublishCrossHostViewInput {
  readonly hostId: string;
  readonly hostLabel?: string | null;
  readonly agentId: string;
  readonly localTerminalId?: string | null;
  readonly viewerId: string;
  readonly settled?: boolean;
  readonly subscriptionBacked?: boolean;
}

export interface RemoteHostMappingsInput {
  readonly currentServerId?: string | null;
  /** Online matched remote `serverId` -> set of `<machine>` names appearing in this host's overview. */
  readonly machinesByServerId: ReadonlyMap<string, ReadonlySet<string>>;
  /** Remote `<machine>` name -> backends seen for that machine in this host's overview. */
  readonly backendsByMachine: ReadonlyMap<string, ReadonlySet<BackendKind>>;
  /** `${remoteServerId}\0${remoteAgentId}` -> this host's exact remote `terminalId` (`hc:homelab/t3`, `rex:...`). */
  readonly agentToRemoteTerminalId: ReadonlyMap<string, string>;
  /** This host's remote `terminalId` -> currently reconciled owner `remoteAgentId` on that remote host, when known. */
  readonly remoteTerminalToOwnerAgentId?: ReadonlyMap<string, string>;
}

export interface CrossHostViewerParticipant {
  readonly instanceId: string;
  registerRpc(sender: CrossHostPaneSeenSender): () => void;
  registerSubscribe(subscriber: CrossHostPaneViewingSubscriber): () => void;
  registerAliasesReader(reader: CrossHostAliasesReader): () => void;
  setLocalHostId(hostId: string | null | undefined): void;
  recordOpenedRemoteChat(serverId: string, remoteAgentId: string, remoteTerminalId: string): void;
  syncRemoteHostMappings(mappings: RemoteHostMappingsInput): void;
  syncRemoteHostAliases(aliases: RemoteHostAliases): void;
  publishView(kind: "heartbeat" | "update", input: PublishCrossHostViewInput): void;
  releaseView(agentId: string, viewerId: string): void;
  dispose(): void;
}

export type HubEvent =
  | { readonly type: "heartbeat"; readonly view: CrossHostActiveView }
  | { readonly type: "update"; readonly view: CrossHostActiveView }
  | { readonly type: "release"; readonly key: string; readonly sourceInstanceId: string };

export interface CrossHostViewerHub {
  readonly activeViews: Map<string, CrossHostActiveView>;
  readonly listeners: Set<(event: HubEvent) => void>;
}

export function getSharedHub(): CrossHostViewerHub {
  const root = globalThis as Record<PropertyKey, unknown>;
  const existing = root[CROSS_HOST_VIEWER_HUB_KEY];
  if (
    existing &&
    typeof existing === "object" &&
    (existing as Partial<CrossHostViewerHub>).activeViews instanceof Map &&
    (existing as Partial<CrossHostViewerHub>).listeners instanceof Set
  ) {
    return existing as CrossHostViewerHub;
  }
  const created: CrossHostViewerHub = {
    activeViews: new Map(),
    listeners: new Set(),
  };
  root[CROSS_HOST_VIEWER_HUB_KEY] = created;
  return created;
}

let nextInstanceSeq = 0;

export function createInstanceId(): string {
  nextInstanceSeq += 1;
  return `inst-${nextInstanceSeq}-${Math.random().toString(36).slice(2, 10)}`;
}
