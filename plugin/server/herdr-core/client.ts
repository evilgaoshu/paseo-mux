import {
  dispatchBackendRequest,
  type BackendMethod,
  type BackendParams,
  type BackendResults,
  type PaneBackend,
} from "../backend/pane-backend.js";
import { listHookIntegrations } from "../backend/hook-store.js";
import { BackendError, type RequestOptions } from "../backend/types.js";
import type { IntegrationListResult, PingResult } from "../backend/protocol.js";
import {
  hcAttachArgs,
  hcAttachCommand,
  HC_ID_PREFIX,
  isHerdrCoreId,
  isRemoteHcAddress,
  parseHcPaneId,
  parseHcTabId,
  parseHcWorkspaceId,
  toHcPaneId,
  toHcTabId,
  toHcWorkspaceId,
} from "./ids.js";
import { DEFAULT_REQUEST_TIMEOUT_MS } from "./transport.js";
import type { HerdrCoreClientOptions } from "./core.js";
import { HerdrCoreAgentsLayer } from "./agents.js";
export {
  DEFAULT_HC_SNAPSHOT_CACHE_TTL_MS,
  DEFAULT_HC_MAX_BUFFER_BYTES,
  DEFAULT_HC_MAX_EVENT_QUEUE,
  HC_FRAME_KIND,
  encodeHcFrame,
  resolveHerdrCoreSocketPath,
} from "./transport.js";
export {
  parseHcWhereLabel,
  mapHcAppToAgentKind,
  mapHcStatusState,
} from "./parse.js";
export type { HerdrCoreClientOptions } from "./core.js";

export {
  hcAttachArgs,
  hcAttachCommand,
  HC_ID_PREFIX,
  isHerdrCoreId,
  isRemoteHcAddress,
  parseHcPaneId,
  parseHcTabId,
  parseHcWorkspaceId,
  toHcPaneId,
  toHcTabId,
  toHcWorkspaceId,
};

export interface HerdrCoreStatusInfo {
  available: boolean;
  socketPath: string;
  version: string | null;
  liveTerminals: number;
  diagnostic?: string;
}

/**
 * Native JSON-RPC 2.0 NDJSON client for `herdr-core` (`hc 0.1.x`).
 * Implements `PaneBackendClient` (`request`, `ping`, `integrationList`, `subscribe`) so `CompositeBackend`
 * can compose `herdr-core`, Rex and `tmux` simultaneously.
 */
export class HerdrCoreClient extends HerdrCoreAgentsLayer implements PaneBackend {
  /** Close all active subscriptions, the persistent RPC socket, and abort any in-flight requests. Idempotent. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const disposeError = new BackendError("aborted", "herdr-core client disposed");
    this.disposeController.abort(disposeError);
    if (this.rpcConn) {
      const conn = this.rpcConn;
      this.rpcConn = null;
      conn.failAll(disposeError);
    }
    this.observerHub.dispose();
    // Drop cached snapshots; the generation bump keeps a fetch already in flight from caching its result.
    this.invalidateSnapshotCache();
    this.revisionByAddr.clear();
    this.pendingLaunches.clear();
    this.lastTtyByAddr.clear();
  }

  /** Probe `herdr-core` daemon availability, version, and live terminal count. */
  async hcStatus(options: RequestOptions = {}): Promise<HerdrCoreStatusInfo> {
    try {
      const status = (await this.rpcCall("server.status", {}, DEFAULT_REQUEST_TIMEOUT_MS, options.signal)) as {
        version?: string;
        live?: number;
      };
      return {
        available: true,
        socketPath: this.socketPath,
        version: typeof status?.version === "string" ? status.version : null,
        liveTerminals: typeof status?.live === "number" ? status.live : 0,
      };
    } catch (error) {
      if (error instanceof BackendError && error.code === "aborted") throw error;
      return {
        available: false,
        socketPath: this.socketPath,
        version: null,
        liveTerminals: 0,
        diagnostic: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** The backend-compatible version/protocol probe (`ping`). */
  async ping(options: RequestOptions = {}): Promise<PingResult> {
    const status = await this.hcStatus(options);
    if (!status.available) {
      throw new BackendError("hc_unavailable", status.diagnostic ?? `herdr-core unreachable at ${this.socketPath}`);
    }
    const cleanVer = (status.version ?? "unknown").replace(/[^A-Za-z0-9._-]/g, "");
    return {
      type: "pong",
      version: cleanVer,
      protocol: 1,
      capabilities: {
        backend: "herdr-core",
        hcVersion: status.version,
        liveTerminals: status.liveTerminals,
        socketPath: this.socketPath,
      },
    };
  }

  /** Report status of installed lightweight session hooks (`herdr-core` natively reports OSC 7501 status). */
  async integrationList(_options: RequestOptions = {}): Promise<IntegrationListResult> {
    const integrations = await listHookIntegrations("herdr-core", {
      home: this.sessionResolveOpts.home,
      env: this.sessionResolveOpts.env,
    });
    return {
      type: "integration_list",
      integrations,
    };
  }

  /** Route a `BackendParams` request to the typed operations below. */
  request<M extends BackendMethod>(
    method: M,
    params?: BackendParams[M],
    options: RequestOptions = {},
  ): Promise<BackendResults[M]> {
    return dispatchBackendRequest(this, "herdr-core", method, params, options);
  }
}

/** Factory creating a `HerdrCoreClient` implementing `PaneBackendClient` over the local `herdr-core` socket. */
export function createHerdrCoreClient(options: HerdrCoreClientOptions = {}): HerdrCoreClient {
  return new HerdrCoreClient(options);
}
