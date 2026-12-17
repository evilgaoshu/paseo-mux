import type { z } from "zod";
import type { HookStatusResolution } from "../shared/observability.js";
import type { HookStatusComparison } from "../shared/rpc.js";
import type { BackendMode, muxSettings } from "../shared/settings.js";
import type { AgentProbeTable } from "./backend/agent-probes.js";
import { createCompositeBackend, type CompositeBackendClient, type PaneBackendClient } from "./backend/composite.js";
import { mergeHookStatusResolutionStats, type ActiveHookPermissionLookup } from "./backend/hook-status.js";
import { BackendError, ClientRetiredError } from "./backend/types.js";
import { createHerdrCoreClient } from "./herdr-core/client.js";
import { createLogger } from "./log.js";
import { createRexClient } from "./rex/client.js";
import { createTmuxClient } from "./tmux/client.js";

const log = createLogger("hook-status");

/** Default debounce window (ms) for coalescing rapid `settings.subscribe()` bursts before retiring clients. */
export const DEFAULT_SETTINGS_RECONCILE_DEBOUNCE_MS = 100;

export type MuxSettingsValues = z.output<typeof muxSettings.schema>;

export type SettingsState<TValues = MuxSettingsValues> =
  | { status: "ready" | "valid"; revision?: string; values: TValues }
  | { status: "invalid"; revision?: string; error: string };

export interface SettingsSource<TValues = MuxSettingsValues> {
  read(): Promise<SettingsState<TValues>>;
  subscribe?(listener: (state: SettingsState<TValues>) => void | Promise<void>): () => void | Promise<void>;
}

export type DisposableBackendClient = PaneBackendClient & {
  dispose(reason?: BackendError): void;
  retireOverviewResources?(): void;
  invalidateSnapshots?(): void;
  getHookStatusComparison?(): HookStatusComparison | null;
  getHookStatusResolution?(): HookStatusResolution | null;
};

export interface BackendClientRuntimeOptions {
  /** Live getter for the experimental `preferHookStatus` setting (defaults to `false`). */
  readonly preferHookStatus: () => boolean;
  /** Optional agent-neutral lookup for active synchronous hook permission waits. */
  readonly getActiveHookPermission?: ActiveHookPermissionLookup;
}

export interface BackendRegistryOptions {
  settings: SettingsSource<MuxSettingsValues>;
  env?: Readonly<Record<string, string | undefined>>;
  probes?: AgentProbeTable;
  debounceMs?: number;
  onInvalidate?: () => void;
  onSettingsChange?: () => void;
  /** Optional agent-neutral lookup for active synchronous hook permission waits (wired into tmux and herdr-core). */
  getActiveHookPermission?: ActiveHookPermissionLookup;
  /** Optional factories for tests; default to the real driver constructors. */
  createHerdrCore?: (socketPath: string, runtime: BackendClientRuntimeOptions) => DisposableBackendClient;
  createRex?: (rexBin: string, runtime: BackendClientRuntimeOptions) => DisposableBackendClient;
  createTmux?: (runtime: BackendClientRuntimeOptions) => DisposableBackendClient;
}

export interface BackendRegistry {
  /** Read validated settings (from latest subscribed push once available, else on-demand `settings.read()`). */
  readSettings(): Promise<MuxSettingsValues>;
  /** Lazily obtain or reuse the active `herdr-core` client for current settings, or `null` when disabled. */
  getHerdrCoreClient(): Promise<PaneBackendClient | null>;
  /** Lazily obtain or reuse the active `rex` client for current settings, or `null` when disabled. */
  getRexClient(): Promise<PaneBackendClient | null>;
  /** Lazily obtain or reuse the active `tmux` client for current settings, or `null` when disabled. */
  getTmuxClient(): Promise<PaneBackendClient | null>;
  /** Lazily obtain or reuse the composite client for current settings. */
  getCompositeClient(): Promise<CompositeBackendClient>;
  /**
   * Pin a backend client (an individual driver or a composite created by this registry) for an open session
   * (P3.7A). While pinned, settings changes retire the client out of the active slot without disposing it until
   * the last pin releases. Returns an idempotent release function.
   */
  pin(client: PaneBackendClient): () => void;
  /** Subscribe to backend config invalidations (e.g. to reset management RPC composite/health caches). */
  onInvalidate(listener: () => void): () => void;
  /** Subscribe to any reconciled settings change (including harness flags, default launch backend, and notifications). */
  onSettingsChange(listener: () => void): () => void;
  /** Read privacy-safe tmux hook-vs-screen shadow comparison counters from an already-active tmux client without starting one. */
  getHookStatusComparison(): HookStatusComparison | null;
  /** Read privacy-safe opt-in hook-first status resolution counters across already-active backends without starting any inactive backend. */
  getHookStatusResolution(): HookStatusResolution | null;
  /** Idempotent shutdown: clears timers, unsubscribes settings, and disposes all active & retired clients. */
  stop(): void;
}

interface ManagedClient {
  readonly kind: "herdr-core" | "rex" | "tmux";
  readonly key: string;
  readonly client: DisposableBackendClient;
  pins: number;
  retired: boolean;
  disposed: boolean;
}

interface BackendConfigKey {
  readonly mode: BackendMode;
  readonly hcKey: string;
  readonly rexKey: string;
}

function normalizeBackendConfig(
  values: Pick<MuxSettingsValues, "backendMode" | "herdrCoreSocketPath" | "rexBin">,
): BackendConfigKey {
  return {
    mode: values.backendMode,
    hcKey: values.herdrCoreSocketPath.trim(),
    rexKey: values.rexBin.trim(),
  };
}

function sameBackendConfig(a: BackendConfigKey, b: BackendConfigKey): boolean {
  return a.mode === b.mode && a.hcKey === b.hcKey && a.rexKey === b.rexKey;
}

function serializeSettingsValues(values: MuxSettingsValues): string {
  const entries = Object.entries(values).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(entries);
}

/**
 * Reactive registry managing the lazy lifecycle of `herdr-core`, `rex`, and `tmux` backend clients.
 *
 * Subscribes to `settings.subscribe()` (with debouncing and automatic fallback to on-demand `settings.read()`),
 * immediately disposing replaced/disabled unpinned clients with `ClientRetiredError` while keeping pinned open
 * chat sessions alive (P3.7A) until their last pin releases.
 */
export function createBackendRegistry(options: BackendRegistryOptions): BackendRegistry {
  const env = options.env ?? process.env;
  const probes = options.probes;
  const debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_SETTINGS_RECONCILE_DEBOUNCE_MS);

  let preferHookStatus = false;
  let initializedPreferHookStatus = false;
  const runtimeOptions: BackendClientRuntimeOptions = {
    preferHookStatus: () => preferHookStatus,
    ...(options.getActiveHookPermission ? { getActiveHookPermission: options.getActiveHookPermission } : {}),
  };

  const createHerdrCore: (socketPath: string) => DisposableBackendClient =
    options.createHerdrCore !== undefined
      ? (socketPath) => options.createHerdrCore!(socketPath, runtimeOptions)
      : (socketPath) =>
          createHerdrCoreClient({
            ...(socketPath ? { socketPath } : {}),
            env,
            ...(probes ? { probes } : {}),
            preferHookStatus: runtimeOptions.preferHookStatus,
            ...(runtimeOptions.getActiveHookPermission
              ? { getActiveHookPermission: runtimeOptions.getActiveHookPermission }
              : {}),
          });

  const createRex: (rexBin: string) => DisposableBackendClient =
    options.createRex !== undefined
      ? (rexBin) => options.createRex!(rexBin, runtimeOptions)
      : (rexBin) =>
          createRexClient({
            ...(rexBin ? { rexBin } : {}),
            env,
            ...(probes ? { probes } : {}),
            preferHookStatus: runtimeOptions.preferHookStatus,
          });

  const createTmux: () => DisposableBackendClient =
    options.createTmux !== undefined
      ? () => options.createTmux!(runtimeOptions)
      : () =>
          createTmuxClient({
            ...(probes ? { probes } : {}),
            preferHookStatus: runtimeOptions.preferHookStatus,
            ...(runtimeOptions.getActiveHookPermission
              ? { getActiveHookPermission: runtimeOptions.getActiveHookPermission }
              : {}),
          });

  let stopped = false;
  let hasSubscribedPush = false;
  let latestSubscribedState: SettingsState<MuxSettingsValues> | null = null;
  let unsubscribe: (() => void | Promise<void>) | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingReconcileValues: MuxSettingsValues | null = null;
  let lastBackendConfig: BackendConfigKey | null = null;
  let lastSettingsKey: string | null = null;

  let activeHc: ManagedClient | null = null;
  let activeRex: ManagedClient | null = null;
  let activeTmux: ManagedClient | null = null;

  const retiredPinned = new Set<ManagedClient>();
  const managedByClient = new WeakMap<PaneBackendClient, ManagedClient>();
  const compositeMembers = new WeakMap<PaneBackendClient, readonly ManagedClient[]>();
  const invalidationListeners = new Set<() => void>();
  if (options.onInvalidate) invalidationListeners.add(options.onInvalidate);
  const settingsChangeListeners = new Set<() => void>();
  if (options.onSettingsChange) settingsChangeListeners.add(options.onSettingsChange);

  let cachedComposite: {
    mode: BackendMode;
    herdrCore: PaneBackendClient | null;
    rex: PaneBackendClient | null;
    tmux: PaneBackendClient | null;
    client: CompositeBackendClient;
  } | null = null;

  const notifyInvalidate = () => {
    for (const listener of [...invalidationListeners]) {
      try {
        listener();
      } catch {
        // Never allow an invalidation listener error to abort settings reconciliation.
      }
    }
  };

  const notifySettingsChange = () => {
    for (const listener of [...settingsChangeListeners]) {
      try {
        listener();
      } catch {
        // Never allow a settings-change listener error to abort settings reconciliation.
      }
    }
  };

  const disposeManaged = (entry: ManagedClient, reason?: BackendError) => {
    if (entry.disposed) return;
    entry.disposed = true;
    retiredPinned.delete(entry);
    entry.client.dispose(reason);
  };

  const retireEntry = (entry: ManagedClient) => {
    if (entry.retired) return;
    entry.retired = true;
    if (entry.pins <= 0) {
      disposeManaged(entry, new ClientRetiredError(`${entry.kind} client retired due to settings change`));
    } else {
      retiredPinned.add(entry);
      entry.client.retireOverviewResources?.();
    }
  };

  const clearPendingDebounce = () => {
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
    pendingReconcileValues = null;
  };

  const reconcile = (values: MuxSettingsValues): void => {
    if (stopped) return;
    const nextSettingsKey = serializeSettingsValues(values);
    const settingsChanged = lastSettingsKey !== null && lastSettingsKey !== nextSettingsKey;
    lastSettingsKey = nextSettingsKey;
    const nextPreferHookStatus = values.preferHookStatus === true;
    const prevPreferHookStatus = preferHookStatus;
    const preferHookStatusChanged = nextPreferHookStatus !== preferHookStatus;
    preferHookStatus = nextPreferHookStatus;
    const nextConfig = normalizeBackendConfig(values);
    if (!initializedPreferHookStatus) {
      initializedPreferHookStatus = true;
      log.info("prefer_hook_status_config", {
        phase: "startup",
        enabled: preferHookStatus,
        backendMode: nextConfig.mode,
      });
    } else if (preferHookStatusChanged) {
      log.info("prefer_hook_status_config", {
        phase: "changed",
        previous: prevPreferHookStatus,
        enabled: preferHookStatus,
        backendMode: nextConfig.mode,
      });
    }
    const useHerdrCore = nextConfig.mode === "auto" || nextConfig.mode === "herdr-core";
    const useRex = nextConfig.mode === "auto" || nextConfig.mode === "rex";
    const useTmux = nextConfig.mode === "auto" || nextConfig.mode === "tmux";

    const toRetire: ManagedClient[] = [];
    let invalidated = false;

    if (activeHc && (!useHerdrCore || activeHc.key !== nextConfig.hcKey)) {
      toRetire.push(activeHc);
      activeHc = null;
      invalidated = true;
    }

    if (activeRex && (!useRex || activeRex.key !== nextConfig.rexKey)) {
      toRetire.push(activeRex);
      activeRex = null;
      invalidated = true;
    }

    if (activeTmux && !useTmux) {
      toRetire.push(activeTmux);
      activeTmux = null;
      invalidated = true;
    }

    if (lastBackendConfig !== null && !sameBackendConfig(lastBackendConfig, nextConfig)) {
      invalidated = true;
    }
    lastBackendConfig = nextConfig;

    if (cachedComposite && cachedComposite.mode !== nextConfig.mode) {
      invalidated = true;
    }

    if (invalidated) {
      cachedComposite = null;
    }

    for (const entry of toRetire) {
      retireEntry(entry);
    }

    if (preferHookStatusChanged) {
      let invalidatedClients = 0;
      for (const entry of [activeHc, activeRex, activeTmux, ...retiredPinned]) {
        if (entry?.client.invalidateSnapshots) {
          entry.client.invalidateSnapshots();
          invalidatedClients += 1;
        }
      }
      log.info("prefer_hook_status_invalidated", {
        enabled: preferHookStatus,
        invalidatedClients,
      });
    }

    if (invalidated) {
      notifyInvalidate();
    }
    if (settingsChanged || invalidated) {
      notifySettingsChange();
    }
  };

  const scheduleReconcile = (values: MuxSettingsValues): void => {
    if (stopped) return;
    pendingReconcileValues = values;
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
    if (debounceMs <= 0) {
      const latest = pendingReconcileValues;
      pendingReconcileValues = null;
      if (latest) reconcile(latest);
      return;
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      const latest = pendingReconcileValues;
      pendingReconcileValues = null;
      if (latest && !stopped) {
        reconcile(latest);
      }
    }, debounceMs);
    debounceTimer.unref?.();
  };

  if (typeof options.settings.subscribe === "function") {
    try {
      unsubscribe = options.settings.subscribe((state) => {
        if (stopped) return;
        hasSubscribedPush = true;
        latestSubscribedState = state;
        if (state.status === "invalid") {
          // Keep live clients working across transient invalid edits; `readSettings()` still surfaces the error.
          clearPendingDebounce();
          return;
        }
        scheduleReconcile(state.values);
      });
    } catch {
      // Tolerate older or faulty hosts; reset any partial sync push so fallback to `settings.read()` still runs.
      hasSubscribedPush = false;
      latestSubscribedState = null;
      clearPendingDebounce();
      unsubscribe = null;
    }
  }

  const readLatestSubscribed = (): MuxSettingsValues | null => {
    if (!hasSubscribedPush || !latestSubscribedState) return null;
    if (latestSubscribedState.status === "invalid") {
      throw new Error(latestSubscribedState.error);
    }
    return latestSubscribedState.values;
  };

  const readSettings = async (): Promise<MuxSettingsValues> => {
    const pushed = readLatestSubscribed();
    if (pushed !== null) return pushed;
    const state = await options.settings.read();
    // If a subscribe push arrived while `settings.read()` was in flight, prefer the newer pushed state
    // so stale read output never overwrites a live push or drops a pending retirement.
    const pushedDuringRead = readLatestSubscribed();
    if (pushedDuringRead !== null) return pushedDuringRead;
    if (state.status === "invalid") {
      throw new Error(state.error);
    }
    if (!stopped) {
      reconcile(state.values);
    }
    return state.values;
  };

  const readAndReconcile = async (): Promise<MuxSettingsValues> => {
    let values = await readSettings();
    // Re-check synchronously after the await microtask so a subscribe push arriving in that window
    // is never overwritten or has its debounce timer canceled in favor of stale values.
    const latest = readLatestSubscribed();
    if (latest !== null) {
      values = latest;
    }
    if (!stopped) {
      clearPendingDebounce();
      reconcile(values);
    }
    return values;
  };

  const ensureHc = (socketPath: string): ManagedClient => {
    const key = socketPath.trim();
    if (activeHc && activeHc.key === key) return activeHc;
    if (activeHc) {
      const old = activeHc;
      activeHc = null;
      cachedComposite = null;
      retireEntry(old);
      notifyInvalidate();
    }
    const client = createHerdrCore(key);
    const entry: ManagedClient = {
      kind: "herdr-core",
      key,
      client,
      pins: 0,
      retired: false,
      disposed: false,
    };
    managedByClient.set(client, entry);
    activeHc = entry;
    return entry;
  };

  const ensureRex = (rexBin: string): ManagedClient => {
    const key = rexBin.trim();
    if (activeRex && activeRex.key === key) return activeRex;
    if (activeRex) {
      const old = activeRex;
      activeRex = null;
      cachedComposite = null;
      retireEntry(old);
      notifyInvalidate();
    }
    const client = createRex(key);
    const entry: ManagedClient = {
      kind: "rex",
      key,
      client,
      pins: 0,
      retired: false,
      disposed: false,
    };
    managedByClient.set(client, entry);
    activeRex = entry;
    return entry;
  };

  const ensureTmux = (): ManagedClient => {
    if (activeTmux) return activeTmux;
    const client = createTmux();
    const entry: ManagedClient = {
      kind: "tmux",
      key: "",
      client,
      pins: 0,
      retired: false,
      disposed: false,
    };
    managedByClient.set(client, entry);
    activeTmux = entry;
    return entry;
  };

  const getHerdrCoreClient = async (): Promise<PaneBackendClient | null> => {
    if (stopped) return null;
    const values = await readAndReconcile();
    if (stopped) return null;
    if (values.backendMode !== "auto" && values.backendMode !== "herdr-core") return null;
    return ensureHc(values.herdrCoreSocketPath).client;
  };

  const getRexClient = async (): Promise<PaneBackendClient | null> => {
    if (stopped) return null;
    const values = await readAndReconcile();
    if (stopped) return null;
    if (values.backendMode !== "auto" && values.backendMode !== "rex") return null;
    return ensureRex(values.rexBin).client;
  };

  const getTmuxClient = async (): Promise<PaneBackendClient | null> => {
    if (stopped) return null;
    const values = await readAndReconcile();
    if (stopped) return null;
    if (values.backendMode !== "auto" && values.backendMode !== "tmux") return null;
    return ensureTmux().client;
  };

  const getCompositeClient = async (): Promise<CompositeBackendClient> => {
    if (stopped) throw new BackendError("aborted", "Backend registry stopped");
    const values = await readAndReconcile();
    if (stopped) throw new BackendError("aborted", "Backend registry stopped");
    const mode = values.backendMode;
    const useHerdrCore = mode === "auto" || mode === "herdr-core";
    const useRex = mode === "auto" || mode === "rex";
    const useTmux = mode === "auto" || mode === "tmux";
    const hcEntry = useHerdrCore ? ensureHc(values.herdrCoreSocketPath) : null;
    const rexEntry = useRex ? ensureRex(values.rexBin) : null;
    const tmuxEntry = useTmux ? ensureTmux() : null;
    const herdrCore = hcEntry?.client ?? null;
    const rex = rexEntry?.client ?? null;
    const tmux = tmuxEntry?.client ?? null;
    if (
      cachedComposite &&
      cachedComposite.mode === mode &&
      cachedComposite.herdrCore === herdrCore &&
      cachedComposite.rex === rex &&
      cachedComposite.tmux === tmux
    ) {
      return cachedComposite.client;
    }
    const client = createCompositeBackend({ mode, herdrCore, rex, tmux });
    const members: ManagedClient[] = [];
    if (hcEntry) members.push(hcEntry);
    if (rexEntry) members.push(rexEntry);
    if (tmuxEntry) members.push(tmuxEntry);
    compositeMembers.set(client, members);
    cachedComposite = { mode, herdrCore, rex, tmux, client };
    return client;
  };

  const pin = (client: PaneBackendClient): (() => void) => {
    const members = compositeMembers.get(client);
    const targets: ManagedClient[] = members
      ? [...members]
      : managedByClient.has(client)
        ? [managedByClient.get(client)!]
        : [];
    if (targets.length === 0) return () => {};

    for (const entry of targets) {
      entry.pins += 1;
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const entry of targets) {
        entry.pins = Math.max(0, entry.pins - 1);
        if (entry.retired && entry.pins === 0 && !entry.disposed) {
          disposeManaged(entry, new ClientRetiredError(`${entry.kind} client retired due to settings change`));
        }
      }
    };
  };

  const onInvalidate = (listener: () => void): (() => void) => {
    invalidationListeners.add(listener);
    return () => {
      invalidationListeners.delete(listener);
    };
  };

  const onSettingsChange = (listener: () => void): (() => void) => {
    settingsChangeListeners.add(listener);
    return () => {
      settingsChangeListeners.delete(listener);
    };
  };

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearPendingDebounce();

    const unsub = unsubscribe;
    unsubscribe = null;
    if (unsub) {
      try {
        const result = unsub();
        if (result && typeof (result as PromiseLike<unknown>).then === "function") {
          Promise.resolve(result).catch(() => {});
        }
      } catch {
        // Ignore unsubscribe failures during shutdown.
      }
    }

    cachedComposite = null;
    notifyInvalidate();
    invalidationListeners.clear();
    settingsChangeListeners.clear();

    const active = [activeHc, activeRex, activeTmux].filter((e): e is ManagedClient => e !== null);
    activeHc = null;
    activeRex = null;
    activeTmux = null;

    for (const entry of active) {
      disposeManaged(entry);
    }
    for (const entry of [...retiredPinned]) {
      disposeManaged(entry);
    }
    retiredPinned.clear();
  };

  const getHookStatusComparison = (): HookStatusComparison | null =>
    activeTmux?.client.getHookStatusComparison?.() ?? null;

  const getHookStatusResolution = (): HookStatusResolution | null =>
    mergeHookStatusResolutionStats({
      tmux: activeTmux?.client.getHookStatusResolution?.(),
      herdrCore: activeHc?.client.getHookStatusResolution?.(),
      rex: activeRex?.client.getHookStatusResolution?.(),
    });

  return {
    readSettings,
    getHerdrCoreClient,
    getRexClient,
    getTmuxClient,
    getCompositeClient,
    pin,
    onInvalidate,
    onSettingsChange,
    getHookStatusComparison,
    getHookStatusResolution,
    stop,
  };
}
