import { useCallback, useEffect, useRef, useState } from "react";
import {
  useAgent,
  usePaseo,
  useRpc,
  type PluginComposerPillItemProps,
  type PluginPaseoApi,
} from "@getpaseo/plugin/client";
import * as PaseoUi from "@getpaseo/plugin/client/ui";
import { ComposerPill } from "@getpaseo/plugin/client/ui";
import {
  backendKindSchema,
  backendSupportsTerminalAttach,
  muxChatReconnectRpc,
  muxChatResyncRpc,
  muxFoldersSuggestRpc,
  muxOverviewRpc,
  TerminalOverlayStateSchema,
  type BackendKind,
  type ReconnectSkipReason,
  type TerminalOverlayStateWire,
} from "../shared/rpc.js";
import { openMuxTerminal, type AttachSpec, type ResolveHome } from "./actions.js";
import { backendLabel, errorMessage, localTerminalIdOnRemote, OVERVIEW_SCREEN_ID, remoteHostOf } from "./helpers.js";
import { parseBackgroundShellCount, withBackgroundShells } from "./background-shells.js";
import { createCatalogFollower } from "./catalog.js";
import { focusWorkspaceTerminal } from "./terminal-focus.js";
import { isForegroundState, useAppForeground } from "./ui/base-hooks.js";
import { useRegisterToast } from "./ui/toast-hook.js";

/** Minimum interval between background -> foreground catch-up detail refreshes for the same agent. */
export const AGENT_DETAIL_FOREGROUND_COOLDOWN_MS = 5_000;
/** Minimum interval between background -> foreground catch-up auto-reconnects for the same agent. */
export const AUTO_RECONNECT_FOREGROUND_COOLDOWN_MS = 20_000;

export interface RuntimeModelInfo {
  readonly model?: string | null;
  readonly thinkingOptionId?: string | null;
}

type UseToastFn = typeof PaseoUi.useToast;
export type ToastApi = ReturnType<UseToastFn>;

function getUseToast(): UseToastFn | undefined {
  if (!("useToast" in PaseoUi)) return undefined;
  const candidate = (PaseoUi as Partial<typeof PaseoUi>).useToast;
  return typeof candidate === "function" ? candidate : undefined;
}

const noopUseToast = (): ToastApi | null => null;

export function useOptionalToast(): ToastApi | null {
  const hook = getUseToast() ?? noopUseToast;
  return hook();
}

export function formatReconnectSkipReason(reason: unknown): string {
  switch (reason as ReconnectSkipReason | undefined) {
    case "already_connected":
      return "chat is already connected";
    case "in_flight":
      return "reconnect is already in progress";
    case "cooldown":
      return "reconnect was just attempted; try again in a moment";
    case "backend_unavailable":
      return "terminal backend is unavailable";
    case "pane_unavailable":
      return "pane or agent is no longer available";
    case "reload_failed":
      return "failed to reload the chat";
    case "stopped":
      return "Mux plugin is stopping";
    default:
      return "backend or pane is unavailable";
  }
}

export function needsReconnect(
  agent: { readonly status?: string | null; readonly lastError?: string | null } | null | undefined,
): boolean {
  return agent?.status === "error" || (agent?.status === "closed" && Boolean(agent?.lastError));
}

/**
 * Matches `MuxChatViewer` and `MuxPendingSteersPill`: only unarchived `mux-*` chats mount
 * active hooks or render pills, keeping zero overhead on native Paseo and archived chats.
 */
export const selectIsLiveMuxAgent = (agent: { readonly provider: string; readonly archivedAt?: string | null }): boolean =>
  typeof agent.provider === "string" && agent.provider.startsWith("mux-") && !agent.archivedAt;

export interface MuxBindingMeta {
  readonly backend: BackendKind;
  readonly terminalId: string;
  readonly paneId: string | null;
  readonly workspaceId: string | null;
  readonly canConfigureModel: boolean | null;
  readonly canConfigureThinking: boolean | null;
  readonly terminalOverlay: TerminalOverlayStateWire | null;
  /** Background shells read from the live terminal footer; `null` = unknown (never treated as 0). */
  readonly backgroundShellCount: number | null;
}

interface AgentSnapshotLike {
  readonly id?: string;
  readonly provider: string;
  readonly status?: string | null;
  readonly archivedAt?: string | null;
  readonly lastError?: string | null;
  readonly title?: string | null;
  readonly cwd?: string | null;
  readonly runtimeInfo?: RuntimeModelInfo | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}

export interface MuxAgentDetail {
  readonly agentId: string;
  readonly provider: string;
  readonly status: string | null;
  readonly archivedAt: string | null;
  readonly lastError: string | null;
  readonly title: string | null;
  readonly cwd: string | null;
  readonly runtimeInfo: RuntimeModelInfo | null;
  readonly muxMeta: MuxBindingMeta | null;
}

interface AgentDetailEntry {
  mountCount: number;
  detail: MuxAgentDetail | null;
  listeners: Set<() => void>;
  inFlight: boolean;
  pendingRefresh: boolean;
  inFlightWaiters: Array<(detail: MuxAgentDetail | null) => void>;
  pendingWaiters: Array<(detail: MuxAgentDetail | null) => void>;
  lastTrigger: unknown;
  lastRefreshAt: number | null;
  lastPaseo: PluginPaseoApi | null;
  unsubscribe: (() => void) | null;
}

// Per-agent live detail store shared across `MuxTerminalPill` and `MuxReconnectPill`.
// `PluginAgentSnapshot` from `useAgent` omits `runtimeInfo` and `lastError`
// in Paseo 0.20/0.21, so live Mux pills fetch only the currently visible agent via
// `paseo.agents.ref(agentId).refresh()` (deduped across pills, zero `agents.list` scan) whenever
// `useAgent` delivers a new snapshot for that agent.
const entriesByAgent = new Map<string, AgentDetailEntry>();
const catalogFollowers = new WeakMap<object, ReturnType<typeof createCatalogFollower>>();

function getCatalogFollower(paseo: PluginPaseoApi): ReturnType<typeof createCatalogFollower> {
  let follower = catalogFollowers.get(paseo);
  if (!follower) {
    follower = createCatalogFollower(paseo);
    catalogFollowers.set(paseo, follower);
  }
  return follower;
}

function parseMuxBindingMeta(metadata: unknown): MuxBindingMeta | null {
  if (!metadata || typeof metadata !== "object" || !("mux" in metadata)) return null;
  const mux = (metadata as { mux?: unknown }).mux;
  if (!mux || typeof mux !== "object") return null;
  const record = mux as {
    backend?: unknown;
    terminalId?: unknown;
    paneId?: unknown;
    workspaceId?: unknown;
    canConfigureModel?: unknown;
    canConfigureThinking?: unknown;
    terminalOverlay?: unknown;
    backgroundShellCount?: unknown;
  };
  const parsedBackend = backendKindSchema.safeParse(record.backend);
  if (!parsedBackend.success || typeof record.terminalId !== "string" || !record.terminalId.trim()) return null;
  const parsedOverlay = TerminalOverlayStateSchema.safeParse(record.terminalOverlay);
  return {
    backend: parsedBackend.data,
    terminalId: record.terminalId.trim(),
    paneId: typeof record.paneId === "string" && record.paneId.trim() ? record.paneId.trim() : null,
    workspaceId: typeof record.workspaceId === "string" && record.workspaceId.trim() ? record.workspaceId.trim() : null,
    canConfigureModel: typeof record.canConfigureModel === "boolean" ? record.canConfigureModel : null,
    canConfigureThinking: typeof record.canConfigureThinking === "boolean" ? record.canConfigureThinking : null,
    terminalOverlay: parsedOverlay.success ? parsedOverlay.data : null,
    backgroundShellCount: parseBackgroundShellCount(record.backgroundShellCount),
  };
}

/** Concise terminal pane + host context formatted for `MuxTerminalPill` tooltip (e.g. `tmux:%0 · local`). */
export function formatMuxPaneContext(meta: Pick<MuxBindingMeta, "terminalId">): string {
  const remoteHost = remoteHostOf(meta.terminalId);
  const localId = localTerminalIdOnRemote(meta.terminalId);
  const colon = meta.terminalId.indexOf(":");
  const prefix = colon >= 0 ? meta.terminalId.slice(0, colon + 1) : "";
  const shortId = remoteHost && localId ? `${prefix}${localId}` : meta.terminalId;
  return `${shortId} · ${remoteHost ?? "local"}`;
}

function toMuxAgentDetail(agentId: string, raw: AgentSnapshotLike | null | undefined): MuxAgentDetail | null {
  if (!raw || typeof raw.provider !== "string") return null;
  const runtimeInfo = raw.runtimeInfo
    ? {
        model: raw.runtimeInfo.model ?? null,
        thinkingOptionId: raw.runtimeInfo.thinkingOptionId ?? null,
      }
    : null;
  return {
    agentId,
    provider: raw.provider,
    status: raw.status ?? null,
    archivedAt: raw.archivedAt ?? null,
    lastError: raw.lastError ?? null,
    title: typeof raw.title === "string" ? raw.title : null,
    cwd: typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd.trim() : null,
    runtimeInfo,
    muxMeta: parseMuxBindingMeta(raw.metadata),
  };
}

function sameDetail(a: MuxAgentDetail | null, b: MuxAgentDetail | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.agentId === b.agentId &&
    a.provider === b.provider &&
    a.status === b.status &&
    a.archivedAt === b.archivedAt &&
    a.lastError === b.lastError &&
    a.title === b.title &&
    a.cwd === b.cwd &&
    (a.runtimeInfo?.model ?? null) === (b.runtimeInfo?.model ?? null) &&
    (a.runtimeInfo?.thinkingOptionId ?? null) === (b.runtimeInfo?.thinkingOptionId ?? null) &&
    (a.muxMeta?.backend ?? null) === (b.muxMeta?.backend ?? null) &&
    (a.muxMeta?.terminalId ?? null) === (b.muxMeta?.terminalId ?? null) &&
    (a.muxMeta?.paneId ?? null) === (b.muxMeta?.paneId ?? null) &&
    (a.muxMeta?.workspaceId ?? null) === (b.muxMeta?.workspaceId ?? null) &&
    (a.muxMeta?.canConfigureModel ?? null) === (b.muxMeta?.canConfigureModel ?? null) &&
    (a.muxMeta?.canConfigureThinking ?? null) === (b.muxMeta?.canConfigureThinking ?? null) &&
    (a.muxMeta?.terminalOverlay ?? null) === (b.muxMeta?.terminalOverlay ?? null) &&
    (a.muxMeta?.backgroundShellCount ?? null) === (b.muxMeta?.backgroundShellCount ?? null)
  );
}

function updateEntryDetail(agentId: string, entry: AgentDetailEntry, next: MuxAgentDetail | null): void {
  if (entriesByAgent.get(agentId) !== entry) return;
  if (sameDetail(entry.detail, next)) return;
  entry.detail = next;
  for (const listener of entry.listeners) listener();
}

function acquireAgentDetailEntry(agentId: string, paseo: PluginPaseoApi | null): () => void {
  let entry = entriesByAgent.get(agentId);
  if (!entry) {
    entry = {
      mountCount: 0,
      detail: null,
      listeners: new Set(),
      inFlight: false,
      pendingRefresh: false,
      inFlightWaiters: [],
      pendingWaiters: [],
      lastTrigger: undefined,
      lastRefreshAt: null,
      lastPaseo: paseo,
      unsubscribe: null,
    };
    entriesByAgent.set(agentId, entry);
    if (paseo && typeof paseo.agents?.ref === "function") {
      try {
        const ref = paseo.agents.ref(agentId);
        const current = typeof ref?.current === "function" ? ref.current() : null;
        if (current) entry.detail = toMuxAgentDetail(agentId, current);
        if (typeof ref?.subscribe === "function") {
          const boundEntry = entry;
          entry.unsubscribe = ref.subscribe((update) => {
            if (update.kind === "upsert") {
              updateEntryDetail(agentId, boundEntry, toMuxAgentDetail(agentId, update.agent));
            } else if (update.kind === "remove") {
              updateEntryDetail(agentId, boundEntry, null);
            }
          });
        }
      } catch {
        // Best-effort local listener; refresh still runs below.
      }
    }
  }
  entry.mountCount += 1;
  entry.lastPaseo = paseo;

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = entriesByAgent.get(agentId);
    if (!current) return;
    current.mountCount -= 1;
    if (current.mountCount <= 0) {
      current.unsubscribe?.();
      current.unsubscribe = null;
      current.listeners.clear();
      const waiters = [...current.inFlightWaiters, ...current.pendingWaiters];
      current.inFlightWaiters = [];
      current.pendingWaiters = [];
      entriesByAgent.delete(agentId);
      for (const resolve of waiters) resolve(null);
    }
  };
}

function requestAgentDetailRefresh(
  agentId: string,
  paseo: PluginPaseoApi | null,
  trigger: unknown,
  options: { readonly force?: boolean; readonly minIntervalMs?: number } = {},
  onSettled?: (detail: MuxAgentDetail | null) => void,
): void {
  const entry = entriesByAgent.get(agentId);
  if (!entry || !paseo || typeof paseo.agents?.ref !== "function") {
    onSettled?.(null);
    return;
  }
  if (!isForegroundState()) {
    onSettled?.(null);
    return;
  }
  const now = Date.now();
  if (options.force) {
    const hasUnseenTrigger = entry.lastTrigger !== trigger || entry.pendingRefresh;
    if (
      !hasUnseenTrigger &&
      options.minIntervalMs !== undefined &&
      entry.lastRefreshAt !== null &&
      now - entry.lastRefreshAt < options.minIntervalMs
    ) {
      onSettled?.(entry.detail);
      return;
    }
    if (entry.inFlight) {
      if (hasUnseenTrigger) {
        entry.lastTrigger = trigger;
        entry.lastPaseo = paseo;
        entry.pendingRefresh = true;
      }
      if (onSettled) {
        (hasUnseenTrigger ? entry.pendingWaiters : entry.inFlightWaiters).push(onSettled);
      }
      return;
    }
    entry.lastTrigger = trigger;
    entry.lastPaseo = paseo;
  } else {
    if (entry.lastTrigger === trigger) {
      onSettled?.(entry.detail);
      return;
    }
    entry.lastTrigger = trigger;
    entry.lastPaseo = paseo;
    if (entry.inFlight) {
      entry.pendingRefresh = true;
      if (onSettled) entry.pendingWaiters.push(onSettled);
      return;
    }
  }

  if (onSettled) entry.inFlightWaiters.push(onSettled);

  const drainWaiters = (waiters: Array<(detail: MuxAgentDetail | null) => void>, value: MuxAgentDetail | null) => {
    for (const resolve of waiters.splice(0)) resolve(value);
  };

  const run = (activePaseo: PluginPaseoApi) => {
    const ref = isForegroundState() ? activePaseo.agents.ref(agentId) : null;
    if (typeof ref?.refresh !== "function") {
      drainWaiters(entry.inFlightWaiters, null);
      drainWaiters(entry.pendingWaiters, null);
      return;
    }
    entry.inFlight = true;
    entry.pendingRefresh = false;
    entry.lastRefreshAt = Date.now();
    let fetchedDetail: MuxAgentDetail | null = null;
    void Promise.resolve(ref.refresh())
      .then(
        (result) => {
          fetchedDetail = toMuxAgentDetail(agentId, result?.agent ?? null);
          updateEntryDetail(agentId, entry, fetchedDetail);
        },
        () => {
          // Best-effort: retain last known detail if a single fetch fails while offline.
        },
      )
      .finally(() => {
        entry.inFlight = false;
        drainWaiters(entry.inFlightWaiters, fetchedDetail);
        if (entriesByAgent.get(agentId) === entry && entry.pendingRefresh && entry.lastPaseo && isForegroundState()) {
          entry.pendingRefresh = false;
          entry.inFlightWaiters.push(...entry.pendingWaiters.splice(0));
          run(entry.lastPaseo);
        } else {
          drainWaiters(entry.pendingWaiters, null);
        }
      });
  };

  run(paseo);
}

function subscribeAgentDetail(agentId: string, listener: () => void): () => void {
  const entry = entriesByAgent.get(agentId);
  if (!entry) return () => {};
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
  };
}

function readAgentDetail(agentId: string): MuxAgentDetail | null {
  return entriesByAgent.get(agentId)?.detail ?? null;
}

/**
 * Request an immediate single-agent detail refresh (e.g. after a user-initiated panel close).
 * Resolves with the refreshed detail once the request settles, or `null` if unavailable/failed.
 */
export function refreshMuxAgentDetail(agentId: string, paseo: PluginPaseoApi | null): Promise<MuxAgentDetail | null> {
  return new Promise<MuxAgentDetail | null>((resolve) => {
    requestAgentDetailRefresh(agentId, paseo, Symbol("manual-refresh"), { force: true }, resolve);
  });
}

/**
 * Live agent details for a visible Mux chat. Combines synchronous `useAgent` fields with a
 * deduplicated single-agent `paseo.agents.ref(agentId).refresh()` whenever the agent updates,
 * so `runtimeInfo` and `lastError` stay fresh without scanning `agents.list`.
 */
export function useMuxAgentDetail(agentId: string): MuxAgentDetail | null {
  const snapshot = useAgent(agentId) as AgentSnapshotLike | null;
  const paseo = usePaseo();
  const foreground = useAppForeground();
  const [fetched, setFetched] = useState<MuxAgentDetail | null>(() => readAgentDetail(agentId));
  const prevForegroundRef = useRef(foreground);

  useEffect(() => {
    const release = acquireAgentDetailEntry(agentId, paseo);
    setFetched(readAgentDetail(agentId));
    const unsub = subscribeAgentDetail(agentId, () => {
      setFetched(readAgentDetail(agentId));
    });
    return () => {
      unsub();
      release();
    };
  }, [agentId, paseo]);

  useEffect(() => {
    const wasForeground = prevForegroundRef.current;
    prevForegroundRef.current = foreground;
    if (!foreground) return;
    if (!snapshot || !selectIsLiveMuxAgent(snapshot)) return;
    // Skip redundant refresh only when the snapshot already supplied all live detail fields.
    if (snapshot.runtimeInfo !== undefined && snapshot.lastError !== undefined && snapshot.metadata !== undefined) return;
    if (!wasForeground) {
      // Returned to foreground: perform one catch-up refresh, guarded by cooldown.
      requestAgentDetailRefresh(agentId, paseo, snapshot, {
        force: true,
        minIntervalMs: AGENT_DETAIL_FOREGROUND_COOLDOWN_MS,
      });
      return;
    }
    requestAgentDetailRefresh(agentId, paseo, snapshot);
  }, [agentId, foreground, paseo, snapshot]);

  if (!snapshot || !selectIsLiveMuxAgent(snapshot)) return null;
  const activeFetched = fetched && fetched.agentId === agentId ? fetched : null;
  const archivedAt = snapshot.archivedAt ?? activeFetched?.archivedAt ?? null;
  if (archivedAt) return null;
  const snapshotMeta = parseMuxBindingMeta(snapshot.metadata);
  const snapshotCwd = typeof snapshot.cwd === "string" && snapshot.cwd.trim() ? snapshot.cwd.trim() : null;
  return {
    agentId,
    provider: snapshot.provider,
    status: snapshot.status ?? activeFetched?.status ?? null,
    archivedAt: null,
    lastError: snapshot.lastError !== undefined ? (snapshot.lastError ?? null) : (activeFetched?.lastError ?? null),
    title: snapshot.title !== undefined ? (snapshot.title ?? null) : (activeFetched?.title ?? null),
    cwd: snapshotCwd ?? activeFetched?.cwd ?? null,
    runtimeInfo:
      snapshot.runtimeInfo !== undefined ? (snapshot.runtimeInfo ?? null) : (activeFetched?.runtimeInfo ?? null),
    muxMeta: snapshotMeta ?? activeFetched?.muxMeta ?? null,
  };
}

/**
 * Composer pill linking any live Mux chat back to the Mux overview screen.
 * Exported as a plain function component (never `React.memo`).
 */
export function MuxHomePill({ agentId, workspaceId, openScreen }: PluginComposerPillItemProps) {
  useRegisterToast();
  const isLiveMuxAgent = useAgent(agentId, selectIsLiveMuxAgent);
  const handlePress = useCallback(() => {
    openScreen({ screenId: OVERVIEW_SCREEN_ID });
  }, [openScreen]);

  if (!agentId || !workspaceId || !isLiveMuxAgent) return null;
  return (
    <ComposerPill
      icon="House"
      label="Mux"
      title="Open Mux home"
      onPress={handlePress}
    />
  );
}

function MuxTerminalPillActive({ agentId }: { agentId: string }) {
  const detail = useMuxAgentDetail(agentId);
  const paseo = usePaseo();
  const fetchOverview = useRpc(muxOverviewRpc);
  const suggestFolders = useRpc(muxFoldersSuggestRpc);
  const toast = useOptionalToast();
  const [opening, setOpening] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const muxMeta = detail?.muxMeta ?? null;
  const cwd = detail?.cwd ?? null;
  const supported = Boolean(muxMeta && backendSupportsTerminalAttach(muxMeta.backend));

  const handlePress = useCallback(async () => {
    if (opening || !muxMeta || !backendSupportsTerminalAttach(muxMeta.backend) || !paseo) return;
    setOpening(true);
    try {
      const overview = await Promise.resolve(fetchOverview({ noAutoStart: true })).catch(() => null);
      const matched = overview?.workspaces
        .flatMap((ws) => ws.tabs.flatMap((tab) => tab.agents))
        .find((entry) => entry.terminalId === muxMeta.terminalId);
      const resolvedAttach: AttachSpec | null = matched?.attach ?? null;
      const resolvedCwd = cwd ?? matched?.cwd ?? null;
      const paneTitle = detail?.title?.trim() || muxMeta.terminalId;
      const resolveHome: ResolveHome = async (folder) => (await suggestFolders({ query: folder })).resolved;
      const opened = await openMuxTerminal(
        paseo,
        {
          cwd: resolvedCwd,
          attach: resolvedAttach,
          name: `${backendLabel(muxMeta.backend)}: ${paneTitle}`,
          terminalId: muxMeta.terminalId,
          workspaceId: muxMeta.workspaceId ?? undefined,
        },
        resolveHome,
      );
      focusWorkspaceTerminal(opened.workspaceId, opened.terminalId);
    } catch (error) {
      toast?.error(errorMessage(error));
    } finally {
      if (mountedRef.current) setOpening(false);
    }
  }, [opening, muxMeta, paseo, fetchOverview, cwd, detail?.title, suggestFolders, toast]);

  if (!supported || !muxMeta) return null;
  // Require either a local folder or a remote target (openMuxTerminal resolves `~` locally for remotes).
  if (!cwd && !remoteHostOf(muxMeta.terminalId)) return null;

  return (
    <ComposerPill
      icon="Terminal"
      label={opening ? "Opening…" : withBackgroundShells("Terminal", muxMeta.backgroundShellCount)}
      title={opening ? "Terminal (opening…)" : `Terminal (${formatMuxPaneContext(muxMeta)})`}
      disabled={opening}
      onPress={() => void handlePress()}
    />
  );
}

/**
 * Composer pill opening or focusing the bound pane's interactive Paseo terminal tab directly from its chat.
 * Visible only on live Mux chats whose backend supports `terminalAttach` (e.g. `herdr-core`, `tmux`; hidden on Rex).
 * Exported as a plain function component (never `React.memo`).
 */
export function MuxTerminalPill({ agentId, workspaceId }: PluginComposerPillItemProps) {
  const isLiveMuxAgent = useAgent(agentId, selectIsLiveMuxAgent);
  if (!agentId || !workspaceId || !isLiveMuxAgent) return null;
  return <MuxTerminalPillActive agentId={agentId} />;
}

interface ReconnectUiState {
  readonly agentId: string;
  readonly mode: "reconnect" | "sync";
  readonly status: "idle" | "reconnecting" | "syncing" | "failed";
  readonly reason: string | null;
}

function MuxReconnectPillActive({ agentId }: { agentId: string }) {
  const detail = useMuxAgentDetail(agentId);
  const paseo = usePaseo();
  const reconnectRpc = useRpc(muxChatReconnectRpc);
  const resyncRpc = useRpc(muxChatResyncRpc);
  const toast = useOptionalToast();
  const foreground = useAppForeground();
  const provider = detail?.provider ?? null;
  const rawModel = detail?.runtimeInfo?.model?.trim() || null;
  const rawThinking = detail?.runtimeInfo?.thinkingOptionId?.trim() || null;

  useEffect(() => {
    if (!foreground || !provider || !rawModel || !paseo?.providers) return;
    void getCatalogFollower(paseo)({
      provider,
      runtimeInfo: { model: rawModel, thinkingOptionId: rawThinking },
    });
  }, [foreground, paseo, provider, rawModel, rawThinking]);

  const shouldShow = needsReconnect(detail);
  const [uiState, setUiState] = useState<ReconnectUiState>({
    agentId,
    mode: "reconnect",
    status: "idle",
    reason: null,
  });
  const mountedRef = useRef(true);
  const activeAgentRef = useRef(agentId);
  const autoTriggeredForRef = useRef<string | null>(null);
  const toastRef = useRef<ToastApi | null>(toast);
  const prevForegroundRef = useRef(foreground);
  const lastAutoReconnectAtRef = useRef<number | null>(null);
  const runReconnectRef = useRef<(force: boolean, options?: { readonly allowResyncFallback?: boolean }) => void>(() => {});
  const runResyncRef = useRef<(options?: { readonly allowReconnectFallback?: boolean }) => void>(() => {});
  activeAgentRef.current = agentId;
  toastRef.current = toast;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!shouldShow) {
      autoTriggeredForRef.current = null;
      setUiState((prev) =>
        prev.agentId === agentId && prev.mode === "reconnect" && prev.status === "idle" && prev.reason === null
          ? prev
          : { agentId, mode: "reconnect", status: "idle", reason: null },
      );
    }
  }, [agentId, shouldShow]);

  const runResync = useCallback(
    (options: { readonly allowReconnectFallback?: boolean } = {}) => {
      const allowReconnectFallback = options.allowReconnectFallback ?? true;
      if (typeof resyncRpc !== "function") {
        const reason = formatReconnectSkipReason("already_connected");
        setUiState({ agentId, mode: "reconnect", status: "failed", reason });
        toastRef.current?.error?.(`Reconnect failed: ${reason}`);
        return;
      }
      setUiState({ agentId, mode: "sync", status: "syncing", reason: null });
      let pending: Promise<unknown>;
      try {
        pending = resyncRpc({ agentId });
      } catch (error) {
        pending = Promise.reject(error);
      }
      void Promise.resolve(pending).then(
        (result) => {
          if (!mountedRef.current || activeAgentRef.current !== agentId) return;
          const payload =
            result && typeof result === "object"
              ? (result as { synced?: unknown; status?: unknown; reason?: unknown })
              : null;
          const status = typeof payload?.status === "string" ? payload.status : null;
          if (status === "disconnected") {
            if (allowReconnectFallback) {
              runReconnectRef.current(true, { allowResyncFallback: false });
            } else {
              setUiState({ agentId, mode: "reconnect", status: "idle", reason: null });
            }
            return;
          }
          if (status === "unknown") {
            const detailReason = typeof payload?.reason === "string" ? payload.reason : "unknown";
            console.warn(`[mux] Sync status unknown for ${agentId}: ${detailReason}`);
            setUiState({ agentId, mode: "sync", status: "failed", reason: "unknown" });
            toastRef.current?.error?.("Sync status failed: turn state is still unknown; check the terminal.");
            return;
          }
          if (status === "readonly") {
            console.warn(`[mux] Sync status failed for ${agentId}: readonly`);
            setUiState({ agentId, mode: "sync", status: "failed", reason: "chat is read-only" });
            toastRef.current?.error?.("Sync status failed: chat is read-only.");
            return;
          }
          if (status === "stopped") {
            console.warn(`[mux] Sync status failed for ${agentId}: stopped`);
            setUiState({ agentId, mode: "sync", status: "failed", reason: "Mux plugin is stopping" });
            toastRef.current?.error?.("Sync status failed: Mux plugin is stopping.");
            return;
          }
          if (payload?.synced === true && (status === "idle" || status === "busy")) {
            setUiState({ agentId, mode: "sync", status: "idle", reason: null });
            return;
          }
          const reason = typeof payload?.reason === "string" && payload.reason ? payload.reason : "unexpected response";
          console.warn(`[mux] Sync status failed for ${agentId}: ${reason}`);
          setUiState({ agentId, mode: "sync", status: "failed", reason });
          toastRef.current?.error?.(`Sync status failed: ${reason}`);
        },
        (error) => {
          if (!mountedRef.current || activeAgentRef.current !== agentId) return;
          const reason = errorMessage(error);
          console.warn(`[mux] Sync status failed for ${agentId}: ${reason}`);
          setUiState({ agentId, mode: "sync", status: "failed", reason });
          toastRef.current?.error?.(`Sync status failed: ${reason}`);
        },
      );
    },
    [agentId, resyncRpc],
  );

  const runReconnect = useCallback(
    (force: boolean, options: { readonly allowResyncFallback?: boolean } = {}) => {
      const allowResyncFallback = options.allowResyncFallback ?? true;
      if (force) {
        setUiState({ agentId, mode: "reconnect", status: "reconnecting", reason: null });
      }
      let pending: Promise<unknown> | null = null;
      try {
        if (typeof reconnectRpc === "function") {
          pending = reconnectRpc(force ? { agentId, force: true } : { agentId });
        } else if (typeof paseo?.agents?.ref === "function") {
          const ref = paseo.agents.ref(agentId) as unknown as { refresh?: () => Promise<unknown>; reload?: () => Promise<unknown> };
          if (typeof ref?.reload === "function") {
            pending = (async () => {
              if (typeof ref.refresh === "function") {
                const snap = await ref.refresh();
                const rec = snap && typeof snap === "object" ? (snap as { agent?: { archivedAt?: unknown } | null; archivedAt?: unknown }) : null;
                const agent = rec && "agent" in rec ? rec.agent : rec;
                if (!agent || typeof agent !== "object" || Boolean(agent.archivedAt)) {
                  return { reconnected: [], skipped: [agentId], skipReasons: { [agentId]: "pane_unavailable" } };
                }
              }
              return ref.reload!();
            })();
          }
        }
      } catch (error) {
        pending = Promise.reject(error);
      }
      const reportFailure = (reason: string) => {
        console.warn(`[mux] Reconnect failed for ${agentId}: ${reason}`);
        if (force && mountedRef.current && activeAgentRef.current === agentId) {
          setUiState({ agentId, mode: "reconnect", status: "failed", reason });
          toastRef.current?.error?.(`Reconnect failed: ${reason}`);
        }
      };
      if (!pending) {
        if (force) reportFailure("reconnect is unavailable");
        return;
      }
      void Promise.resolve(pending).then(
        (result) => {
          if (!mountedRef.current || activeAgentRef.current !== agentId) return;
          const payload =
            result && typeof result === "object"
              ? (result as { reconnected?: unknown; skipped?: unknown; skipReasons?: unknown })
              : null;
          const reconnected = Boolean(Array.isArray(payload?.reconnected) && payload.reconnected.includes(agentId));
          const skipped = Boolean(Array.isArray(payload?.skipped) && payload.skipped.includes(agentId));
          const rawSkipReason =
            payload?.skipReasons && typeof payload.skipReasons === "object" && !Array.isArray(payload.skipReasons)
              ? (payload.skipReasons as Record<string, unknown>)[agentId]
              : undefined;
          if (skipped && !reconnected && rawSkipReason === "already_connected") {
            if (typeof resyncRpc === "function") {
              if (force && allowResyncFallback) {
                runResyncRef.current({ allowReconnectFallback: false });
              } else {
                setUiState((prev) =>
                  !force && prev.agentId === agentId && (prev.status === "reconnecting" || prev.status === "syncing")
                    ? prev
                    : { agentId, mode: "sync", status: "idle", reason: null },
                );
              }
              return;
            }
            if (force) reportFailure(formatReconnectSkipReason(rawSkipReason));
            return;
          }
          if (!force) return;
          if (skipped && !reconnected) {
            reportFailure(formatReconnectSkipReason(rawSkipReason));
            return;
          }
          setUiState({ agentId, mode: "reconnect", status: "idle", reason: null });
        },
        (error) => {
          if (!mountedRef.current || activeAgentRef.current !== agentId) return;
          reportFailure(errorMessage(error));
        },
      );
    },
    [agentId, paseo, reconnectRpc, resyncRpc],
  );
  runReconnectRef.current = runReconnect;
  runResyncRef.current = runResync;

  // Trigger one non-forced reconnect when a visible Mux chat enters error / closed-with-lastError
  // while in the foreground, or once on returning to the foreground (guarded by cooldown) if still disconnected.
  useEffect(() => {
    const wasForeground = prevForegroundRef.current;
    prevForegroundRef.current = foreground;
    if (!foreground || !shouldShow) return;
    if (autoTriggeredForRef.current !== agentId) {
      autoTriggeredForRef.current = agentId;
      lastAutoReconnectAtRef.current = Date.now();
      runReconnect(false);
      return;
    }
    if (!wasForeground) {
      const now = Date.now();
      if (
        lastAutoReconnectAtRef.current === null ||
        now - lastAutoReconnectAtRef.current >= AUTO_RECONNECT_FOREGROUND_COOLDOWN_MS
      ) {
        lastAutoReconnectAtRef.current = now;
        runReconnect(false);
      }
    }
  }, [agentId, foreground, shouldShow, runReconnect]);

  const current =
    uiState.agentId === agentId
      ? uiState
      : { agentId, mode: "reconnect" as const, status: "idle" as const, reason: null };

  const handlePress = useCallback(() => {
    if (current.mode === "sync") {
      runResync({ allowReconnectFallback: true });
    } else {
      runReconnect(true, { allowResyncFallback: true });
    }
  }, [current.mode, runReconnect, runResync]);

  if (!shouldShow) return null;

  const label =
    current.mode === "sync"
      ? current.status === "syncing"
        ? "Syncing…"
        : "Sync status"
      : current.status === "reconnecting"
        ? "Reconnecting…"
        : current.status === "failed"
          ? "Reconnect failed"
          : "Reconnect";
  const title =
    current.mode === "sync"
      ? current.status === "syncing"
        ? "Syncing chat status with the terminal…"
        : current.status === "failed"
          ? current.reason === "unknown"
            ? "Turn state is still unknown; check the terminal, then tap Sync status to retry."
            : `Sync status failed: ${current.reason ?? "Something went wrong"}. Tap Sync status to retry.`
          : "Sync chat status with the terminal"
      : current.status === "reconnecting"
        ? "Reconnecting Mux chat…"
        : current.status === "failed"
          ? `Reconnect failed: ${current.reason ?? "Something went wrong"}. Tap to retry.`
          : "Reconnect Mux chat";

  return (
    <ComposerPill
      icon="RefreshCw"
      label={label}
      title={title}
      disabled={current.status === "reconnecting" || current.status === "syncing"}
      onPress={handlePress}
    />
  );
}

/**
 * Composer pill shown when a live Mux chat is in `error` or `closed`-with-`lastError` state.
 * Auto-triggers a targeted reconnect on entry and allows manual forced retry on press.
 * Exported as a plain function component (never `React.memo`).
 */
export function MuxReconnectPill({ agentId, workspaceId }: PluginComposerPillItemProps) {
  const isLiveMuxAgent = useAgent(agentId, selectIsLiveMuxAgent);
  if (!agentId || !workspaceId || !isLiveMuxAgent) return null;
  return <MuxReconnectPillActive agentId={agentId} />;
}
