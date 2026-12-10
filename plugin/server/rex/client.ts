import {
  dispatchBackendRequest,
  type BackendMethod,
  type BackendParams,
  type BackendResults,
  type PaneBackend,
} from "../backend/pane-backend.js";
import { mergeSubscriptions } from "../backend/observer.js";
import {
  BackendError,
  type BackendSubscription,
  type RequestOptions,
  type SubscriptionDescriptor,
} from "../backend/types.js";
import type { IntegrationListResult, PingResult } from "../backend/protocol.js";
import { listHookIntegrations } from "../backend/hook-store.js";
import {
  clearRexSessionHook,
  readRexSessionHook,
  rexHookStateDir,
  rexSessionHookFilePath,
  writeRexSessionHook,
  type RexHookStoreOptions,
} from "./hooks.js";
import {
  isRexId,
  isValidRexBlockId,
  isValidRexHost,
  isValidRexSessionId,
  isValidRexUuid,
  isValidRexWindowId,
  parseRexPaneId,
  parseRexPaneTarget,
  parseRexTabId,
  parseRexTabTarget,
  parseRexWorkspaceId,
  parseRexWorkspaceTarget,
  REX_ID_PREFIX,
  rexFocusArgs,
  rexFocusCommand,
  sanitizeRexBlockFilename,
  toRexPaneId,
  toRexTabId,
  toRexWorkspaceId,
  type RexTarget,
} from "./ids.js";
import { createRexObserver, DEFAULT_REX_REMOTE_RECONCILE_INTERVAL_MS, type RexChildProcess, type RexSpawnFn } from "./observer.js";
import { isEnoentBinaryError, isRexServerUnreachable } from "./transport.js";
import { asNumber, asRecord, asString, parseJsonSafe, parseRexVersionJson } from "./parse.js";
import type { RexClientOptions } from "./core.js";
import { RexAgentsLayer } from "./agents.js";
export {
  REX_BLOCK_EVENT_ARGV_MAX_BYTES,
  isRexServerUnreachable,
  defaultRexCandidatePaths,
  resolveRexBin,
  type RexExecFn,
  type ResolveRexBinOptions,
} from "./transport.js";
export {
  parseRexVersionJson,
  parseRexHostsJson,
  parseRexFileUrl,
  mapRexProgramStatus,
  mapRexKeyName,
} from "./parse.js";
export type { RexClientOptions } from "./core.js";

export {
  clearRexSessionHook,
  isRexId,
  isValidRexBlockId,
  isValidRexHost,
  isValidRexSessionId,
  isValidRexUuid,
  isValidRexWindowId,
  parseRexPaneId,
  parseRexPaneTarget,
  parseRexTabId,
  parseRexTabTarget,
  parseRexWorkspaceId,
  parseRexWorkspaceTarget,
  readRexSessionHook,
  REX_ID_PREFIX,
  rexFocusArgs,
  rexFocusCommand,
  rexHookStateDir,
  rexSessionHookFilePath,
  sanitizeRexBlockFilename,
  toRexPaneId,
  toRexTabId,
  toRexWorkspaceId,
  writeRexSessionHook,
  type RexChildProcess,
  type RexHookStoreOptions,
  type RexSpawnFn,
  type RexTarget,
};

export interface RexStatusInfo {
  installed: boolean;
  running: boolean;
  version: string | null;
  sessions: number;
  blocks: number;
  diagnostic?: string;
}

/**
 * Superlogical `Rex` CLI backend implementing `PaneBackendClient`.
 * Enforces `--autostart=false` + `REX_AUTOSTART=0` on every call and validates `rex version --json`
 * so Debian/Fedora Perl `(R)?ex` is never misidentified as Superlogical Rex.
 */
export class RexClient extends RexAgentsLayer implements PaneBackend {
  /** Terminate all active event subscriptions and abort any in-flight or background Rex commands. Idempotent. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.disposeController.abort(new BackendError("aborted", "rex client disposed"));
    this.observerHub.dispose();
    for (const close of [...this.activeSubscriptions]) {
      close();
    }
    this.activeSubscriptions.clear();
    this.customNames.clear();
    this.revisionByBlock.clear();
    this.pendingLaunches.clear();
    this.hostSnapshots.clear();
    this.hostInFlight.clear();
    this.hostGeneration.clear();
    this.remoteFailureCount.clear();
    this.cachedRemoteHosts = null;
    this.remoteHostsInFlight = null;
  }

  /** Probe Rex installation (rejecting Perl `(R)?ex`) and live server status without autostarting. */
  async rexStatus(options: RequestOptions = {}): Promise<RexStatusInfo> {
    let version: string | null = null;
    try {
      const { stdout } = await this.execRex(["version", "--json"], {
        signal: options.signal,
        env: this.baseEnv,
      });
      version = parseRexVersionJson(stdout);
      if (!version) {
        return {
          installed: false,
          running: false,
          version: null,
          sessions: 0,
          blocks: 0,
          diagnostic: "Found non-Superlogical rex binary (expected JSON from 'rex version --json')",
        };
      }
    } catch (error) {
      if (error instanceof BackendError && error.code === "aborted") throw error;
      return {
        installed: false,
        running: false,
        version: null,
        sessions: 0,
        blocks: 0,
        diagnostic: isEnoentBinaryError(error)
          ? "rex binary not found on PATH or standard install locations"
          : `rex version check failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    try {
      const { stdout } = await this.runServerFor(null, ["server", "status", "--json"], { signal: options.signal });
      const statusObj = asRecord(parseJsonSafe(stdout));
      const reportedSessions = asNumber(statusObj?.sessions) ?? asNumber(statusObj?.session_count);
      const reportedBlocks = asNumber(statusObj?.blocks) ?? asNumber(statusObj?.block_count);
      const localSessions = reportedSessions === undefined ? (await this.rawListSessionsFor(null, options).catch(() => [])).length : reportedSessions;
      const localBlocks = reportedBlocks === undefined ? (await this.rawListBlocksFor(null, options).catch(() => [])).length : reportedBlocks;
      let cachedRemoteSessions = 0;
      let cachedRemoteBlocks = 0;
      for (const [key, snap] of this.hostSnapshots) {
        if (!key) continue;
        cachedRemoteSessions += snap.sessions.length;
        cachedRemoteBlocks += snap.blocks.length;
      }
      this.warmRemoteHostsInBackground();
      return {
        installed: true,
        running: true,
        version: asString(statusObj?.rex_version)?.trim() || asString(statusObj?.version)?.trim() || version,
        sessions: localSessions + cachedRemoteSessions,
        blocks: localBlocks + cachedRemoteBlocks,
      };
    } catch (error) {
      if (error instanceof BackendError && error.code === "aborted") throw error;
      if (isRexServerUnreachable(error)) {
        return {
          installed: true,
          running: false,
          version,
          sessions: 0,
          blocks: 0,
          diagnostic: "Rex installed (no active Rex server running)",
        };
      }
      return {
        installed: true,
        running: false,
        version,
        sessions: 0,
        blocks: 0,
        diagnostic: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** The backend-compatible version/health probe. Throws `rex_unavailable` if Rex is not installed or stopped. */
  async ping(options: RequestOptions = {}): Promise<PingResult> {
    const status = await this.rexStatus(options);
    if (!status.installed || !status.running) {
      throw new BackendError("rex_unavailable", status.diagnostic ?? "Rex server is unavailable");
    }
    const cleanVer = (status.version ?? "unknown").replace(/[^A-Za-z0-9._-]/g, "");
    return {
      type: "pong",
      version: cleanVer,
      protocol: 1,
      capabilities: {
        backend: "rex",
        rexVersion: status.version,
        running: status.running,
        sessions: status.sessions,
        blocks: status.blocks,
      },
    };
  }

  /** Report status of installed lightweight session hooks (Rex natively supports OSC 7501/7577 too). */
  async integrationList(_options: RequestOptions = {}): Promise<IntegrationListResult> {
    const integrations = await listHookIntegrations("rex", {
      home: this.hookOpts.home,
      env: this.hookOpts.env,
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
    return dispatchBackendRequest(this, "Rex", method, params, options);
  }

  /**
   * Push-based subscription backed by `rex --autostart=false events --all --json` (`-S <host>` for remote hosts).
   * Pane/workspace-scoped subscriptions run on their own host; unscoped ones (`pane.updated`, ...) follow every host the
   * scoped ones name, so a chat bound to a remote pane watches that host rather than the local server. With no scoped
   * subscription at all everything runs against the local server.
   */
  subscribe(
    subscriptions: SubscriptionDescriptor[],
    options: { signal?: AbortSignal } = {},
  ): BackendSubscription {
    if (this.disposed) {
      const empty = (async function* () {})();
      return { [Symbol.asyncIterator]: () => empty, close: () => {} };
    }
    const signal = this.effectiveSignal(options.signal);
    const byHost = new Map<string | null, SubscriptionDescriptor[]>();
    const unscoped: SubscriptionDescriptor[] = [];
    for (const sub of subscriptions) {
      const parsed =
        (typeof sub.pane_id === "string" ? parseRexPaneTarget(sub.pane_id) : null) ??
        (typeof sub.workspace_id === "string" ? parseRexWorkspaceTarget(sub.workspace_id) : null);
      if (!parsed) {
        unscoped.push(sub);
        continue;
      }
      const list = byHost.get(parsed.host);
      if (list) list.push(sub);
      else byHost.set(parsed.host, [sub]);
    }
    if (byHost.size === 0) byHost.set(null, []);
    const streams = [...byHost].map(([server, scoped]) => this.observeHost(server, [...scoped, ...unscoped], signal));
    const merged = mergeSubscriptions(streams, signal);
    const close = () => {
      this.activeSubscriptions.delete(close);
      merged.close();
    };
    this.activeSubscriptions.add(close);
    const iterator = (async function* () {
      try {
        yield* merged;
      } finally {
        close();
      }
    })();
    return { [Symbol.asyncIterator]: () => iterator, close };
  }

  private observeHost(server: string | null, subscriptions: SubscriptionDescriptor[], signal?: AbortSignal): BackendSubscription {
    const key = server ? `host:${server}` : "local";
    return this.observerHub.subscribe(
      key,
      subscriptions,
      (upstreamSignal) =>
        createRexObserver({
          rexBin: this.explicitRexBin ?? "rex",
          resolveRexBin: this.spawnRex ? undefined : () => this.resolveBin(),
          server,
          env: this.baseEnv,
          spawnRex: this.spawnRex,
          // Always fetch live for the observed host so pushed `rex events` never diff against a stale TTL cache. The
          // local fetch is shared with (and cached for) overview polls; see fetchLocalSnapshotLive.
          snapshot: (snapSignal) =>
            (server
              ? this.fetchHostSnapshot(server, { signal: snapSignal })
              : this.fetchLocalSnapshotLive({ signal: snapSignal })
            ).then((snap) => ({ panes: snap.panes, agents: snap.agents })),
          signal: upstreamSignal,
          debounceMs: this.debounceMs,
          // A remote fetch is a full SSH scan: space a burst's fetches, never longer than the host's cache TTL (0 when
          // tests inject the runner). Each fetch is still live, and the last event of a burst is always reconciled.
          ...(server ? { minReconcileIntervalMs: Math.min(DEFAULT_REX_REMOTE_RECONCILE_INTERVAL_MS, this.remoteCacheTtlMs) } : {}),
        }),
      { signal },
    );
  }
}

/** Factory creating a `RexClient` implementing `PaneBackendClient` over Superlogical `rex`. */
export function createRexClient(options: RexClientOptions = {}): RexClient {
  return new RexClient(options);
}
