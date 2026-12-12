import { useCallback, useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import {
  useAgent,
  usePaseo,
  useRpc,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  type PluginPaseoApi,
} from "@getpaseo/plugin/client";
import * as PaseoUi from "@getpaseo/plugin/client/ui";
import { ComposerPill, Icon } from "@getpaseo/plugin/client/ui";
import {
  backendKindSchema,
  backendSupportsTerminalAttach,
  muxChatReconnectRpc,
  muxFoldersSuggestRpc,
  muxOverviewRpc,
  type BackendKind,
  type ReconnectSkipReason,
} from "../shared/rpc.js";
import { NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import { openMuxTerminal, type AttachSpec, type ResolveHome } from "./actions.js";
import { backendLabel, errorMessage, localTerminalIdOnRemote, OVERVIEW_SCREEN_ID, remoteHostOf } from "./helpers.js";
import { createCatalogFollower } from "./catalog.js";
import { focusWorkspaceTerminal } from "./terminal-focus.js";
import { isForegroundState, useAppForeground } from "./ui/base-hooks.js";
import { monoFontFamily, SPACE } from "./ui/styles.js";
import { useRegisterToast } from "./ui/toast-hook.js";

/**
 * Maximum character length for the compact composer model badge label (preserves thinking suffix).
 * Paseo's `ComposerPill` caps pill width at `160px` (`~110px` text box after icon/padding/gap), which fits
 * ~17 characters at `fontSize.sm`; capping here prevents host tail-ellipsis from clipping ` · <thinking>`.
 */
export const MAX_RUNTIME_MODEL_BADGE_LENGTH = 17;
/** Minimum interval between background -> foreground catch-up detail refreshes for the same agent. */
export const AGENT_DETAIL_FOREGROUND_COOLDOWN_MS = 5_000;
/** Minimum interval between background -> foreground catch-up auto-reconnects for the same agent. */
export const AUTO_RECONNECT_FOREGROUND_COOLDOWN_MS = 20_000;

export interface RuntimeModelInfo {
  readonly model?: string | null;
  readonly thinkingOptionId?: string | null;
}

function splitRuntimeModelParts(runtimeInfo: RuntimeModelInfo | null | undefined): {
  readonly baseModel: string;
  readonly suffix: string;
} | null {
  const rawModel = runtimeInfo?.model?.trim();
  if (!rawModel || rawModel === NATIVE_DEFAULT_MODEL) return null;
  const slash = rawModel.lastIndexOf("/");
  const shortModel = slash >= 0 ? rawModel.slice(slash + 1) : rawModel;
  if (!shortModel) return null;
  const thinking = runtimeInfo?.thinkingOptionId?.trim();
  if (!thinking || thinking === "off") {
    return { baseModel: shortModel, suffix: "" };
  }
  // Avoid duplicating a thinking suffix already embedded in the model id (e.g. `gemini-4-neon-high`).
  if (shortModel.toLowerCase().endsWith(`-${thinking.toLowerCase()}`)) {
    const splitAt = shortModel.length - thinking.length - 1;
    return { baseModel: shortModel.slice(0, splitAt), suffix: shortModel.slice(splitAt) };
  }
  return { baseModel: shortModel, suffix: ` · ${thinking}` };
}

/** Untruncated model + thinking label used for `ComposerPill.title` (`accessibilityLabel` and tooltip). */
export function formatRuntimeModelFullLabel(runtimeInfo: RuntimeModelInfo | null | undefined): string | null {
  const parts = splitRuntimeModelParts(runtimeInfo);
  return parts ? `${parts.baseModel}${parts.suffix}` : null;
}

/**
 * Compact model + thinking label for `ComposerPill`. Because `ComposerPill` takes a plain string `label`
 * rendered with single-line tail truncation, string truncation is used for long model names so the thinking
 * effort suffix (` · <effort>` or embedded `-<effort>`) is always preserved.
 */
export function formatRuntimeModelBadge(
  runtimeInfo: RuntimeModelInfo | null | undefined,
  maxLength: number = MAX_RUNTIME_MODEL_BADGE_LENGTH,
): string | null {
  const parts = splitRuntimeModelParts(runtimeInfo);
  if (!parts) return null;
  const full = `${parts.baseModel}${parts.suffix}`;
  if (!Number.isFinite(maxLength) || maxLength <= 0 || full.length <= maxLength) {
    return full;
  }
  const budget = maxLength - parts.suffix.length - 1; // Reserve 1 char for "…".
  if (budget <= 0) {
    return parts.suffix
      ? parts.baseModel
        ? `…${parts.suffix}`
        : parts.suffix
      : `${full.slice(0, Math.max(1, maxLength - 1))}…`;
  }
  const head = parts.baseModel.slice(0, budget).replace(/[-_.\s]+$/, "") || parts.baseModel.slice(0, budget);
  return `${head}…${parts.suffix}`;
}

type UseToastFn = typeof PaseoUi.useToast;
type ToastApi = ReturnType<UseToastFn>;

function getUseToast(): UseToastFn | undefined {
  if (!("useToast" in PaseoUi)) return undefined;
  const candidate = (PaseoUi as Partial<typeof PaseoUi>).useToast;
  return typeof candidate === "function" ? candidate : undefined;
}

const noopUseToast = (): ToastApi | null => null;

function useOptionalToast(): ToastApi | null {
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
const selectIsLiveMuxAgent = (agent: { readonly provider: string; readonly archivedAt?: string | null }): boolean =>
  typeof agent.provider === "string" && agent.provider.startsWith("mux-") && !agent.archivedAt;

export interface MuxBindingMeta {
  readonly backend: BackendKind;
  readonly terminalId: string;
  readonly paneId: string | null;
  readonly workspaceId: string | null;
  readonly canConfigureModel: boolean | null;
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

interface MuxAgentDetail {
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
  lastTrigger: unknown;
  lastRefreshAt: number | null;
  lastPaseo: PluginPaseoApi | null;
  unsubscribe: (() => void) | null;
}

// Per-agent live detail store shared across `MuxModelPill`, `MuxModelPopover`, and
// `MuxReconnectPill`. `PluginAgentSnapshot` from `useAgent` omits `runtimeInfo` and `lastError`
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
  };
  const parsedBackend = backendKindSchema.safeParse(record.backend);
  if (!parsedBackend.success || typeof record.terminalId !== "string" || !record.terminalId.trim()) return null;
  return {
    backend: parsedBackend.data,
    terminalId: record.terminalId.trim(),
    paneId: typeof record.paneId === "string" && record.paneId.trim() ? record.paneId.trim() : null,
    workspaceId: typeof record.workspaceId === "string" && record.workspaceId.trim() ? record.workspaceId.trim() : null,
    canConfigureModel: typeof record.canConfigureModel === "boolean" ? record.canConfigureModel : null,
  };
}

/**
 * Resolve whether this live Mux chat can switch models from Paseo (`true`), must switch in the terminal
 * (`false`), or is unknown (`null`, e.g. older server or missing `metadata.mux`).
 */
export function resolveCanConfigureModel(
  meta: Pick<MuxBindingMeta, "terminalId" | "canConfigureModel"> | null | undefined,
): boolean | null {
  if (!meta) return null;
  if (remoteHostOf(meta.terminalId) !== null) return false;
  return meta.canConfigureModel;
}

/** Footer hint for `MuxModelPopover`, accurate to the session's live model-switching capability. */
export function formatModelPopoverHint(canConfigureModel: boolean | null | undefined): string {
  if (canConfigureModel === true) {
    return "Reported by the live TUI. Use Paseo’s model picker below to change models.";
  }
  if (canConfigureModel === false) {
    return "Reported by the live TUI. Change models in the terminal.";
  }
  return "Reported by the live TUI.";
}

/** Concise terminal pane + host context formatted for `MuxModelPopover` (e.g. `tmux:%0 · local`). */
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
    (a.muxMeta?.canConfigureModel ?? null) === (b.muxMeta?.canConfigureModel ?? null)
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
      entriesByAgent.delete(agentId);
    }
  };
}

function requestAgentDetailRefresh(
  agentId: string,
  paseo: PluginPaseoApi | null,
  trigger: unknown,
  options: { readonly force?: boolean; readonly minIntervalMs?: number } = {},
): void {
  const entry = entriesByAgent.get(agentId);
  if (!entry || !paseo || typeof paseo.agents?.ref !== "function") return;
  if (!isForegroundState()) return;
  const now = Date.now();
  if (options.force) {
    const hasUnseenTrigger = entry.lastTrigger !== trigger || entry.pendingRefresh;
    if (
      !hasUnseenTrigger &&
      options.minIntervalMs !== undefined &&
      entry.lastRefreshAt !== null &&
      now - entry.lastRefreshAt < options.minIntervalMs
    ) {
      return;
    }
    if (entry.inFlight) {
      if (hasUnseenTrigger) {
        entry.lastTrigger = trigger;
        entry.pendingRefresh = true;
      }
      return;
    }
    entry.lastTrigger = trigger;
    entry.lastPaseo = paseo;
  } else {
    if (entry.lastTrigger === trigger) return;
    entry.lastTrigger = trigger;
    entry.lastPaseo = paseo;
    if (entry.inFlight) {
      entry.pendingRefresh = true;
      return;
    }
  }

  const run = (activePaseo: PluginPaseoApi) => {
    if (!isForegroundState()) return;
    const ref = activePaseo.agents.ref(agentId);
    if (typeof ref?.refresh !== "function") return;
    entry.inFlight = true;
    entry.pendingRefresh = false;
    entry.lastRefreshAt = Date.now();
    void Promise.resolve(ref.refresh())
      .then(
        (result) => {
          updateEntryDetail(agentId, entry, toMuxAgentDetail(agentId, result?.agent ?? null));
        },
        () => {
          // Best-effort: retain last known detail if a single fetch fails while offline.
        },
      )
      .finally(() => {
        entry.inFlight = false;
        if (entriesByAgent.get(agentId) === entry && entry.pendingRefresh && entry.lastPaseo && isForegroundState()) {
          entry.pendingRefresh = false;
          run(entry.lastPaseo);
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
 * Live agent details for a visible Mux chat. Combines synchronous `useAgent` fields with a
 * deduplicated single-agent `paseo.agents.ref(agentId).refresh()` whenever the agent updates,
 * so `runtimeInfo` and `lastError` stay fresh without scanning `agents.list`.
 */
function useMuxAgentDetail(agentId: string): MuxAgentDetail | null {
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
      label={opening ? "Opening…" : "Terminal"}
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

/**
 * Read-only model, thinking, and terminal pane context popover opened from `MuxModelPill`.
 * Displays full details without looking like a picker or disabled menu.
 */
export function MuxModelPopover({ agentId, theme }: PluginComposerPillPopoverProps) {
  const detail = useMuxAgentDetail(agentId);
  const c = theme.colors;
  const monoFont = monoFontFamily();
  const model = detail?.runtimeInfo?.model?.trim() || null;
  const thinking = detail?.runtimeInfo?.thinkingOptionId?.trim() || null;
  const paneContext = detail?.muxMeta ? formatMuxPaneContext(detail.muxMeta) : null;
  const modelHint = formatModelPopoverHint(resolveCanConfigureModel(detail?.muxMeta));

  return (
    <View
      style={{
        padding: SPACE.md,
        gap: SPACE.sm,
        maxWidth: "100%",
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name="Cpu" size={14} color={c.foregroundMuted} />
        <Text
          accessibilityRole="header"
          numberOfLines={1}
          style={{ color: c.foreground, fontSize: 14, fontWeight: "600", flex: 1, minWidth: 0 }}
        >
          Live terminal session
        </Text>
      </View>

      {model || paneContext ? (
        <View
          style={{
            backgroundColor: c.surface1,
            borderColor: c.border,
            borderWidth: 1,
            borderRadius: 8,
            paddingHorizontal: SPACE.sm,
            paddingVertical: SPACE.sm,
            gap: SPACE.sm,
          }}
        >
          {model ? (
            <View style={{ gap: 2 }}>
              <Text style={{ color: c.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
                Model
              </Text>
              <Text
                selectable
                style={{ color: c.foreground, fontSize: 12, lineHeight: 17, fontFamily: monoFont }}
              >
                {model}
              </Text>
            </View>
          ) : null}
          {thinking || paneContext ? (
            <View
              style={{
                flexDirection: thinking && paneContext ? "row" : "column",
                justifyContent: "space-between",
                gap: SPACE.md,
                ...(model ? { borderTopWidth: 1, borderTopColor: c.border, paddingTop: SPACE.sm } : {}),
              }}
            >
              {thinking ? (
                <View style={{ gap: 2, flexShrink: 1 }}>
                  <Text style={{ color: c.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
                    Thinking
                  </Text>
                  <Text
                    selectable
                    style={{ color: c.foreground, fontSize: 12, lineHeight: 17, fontFamily: monoFont }}
                  >
                    {thinking}
                  </Text>
                </View>
              ) : null}
              {paneContext ? (
                <View style={{ gap: 2, flexShrink: 1, ...(thinking ? { alignItems: "flex-end" } : {}) }}>
                  <Text style={{ color: c.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
                    Pane
                  </Text>
                  <Text
                    selectable
                    style={{ color: c.foreground, fontSize: 12, lineHeight: 17, fontFamily: monoFont }}
                  >
                    {paneContext}
                  </Text>
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : (
        <Text style={{ color: c.foregroundMuted, fontSize: 13, lineHeight: 18 }}>
          No active model reported.
        </Text>
      )}

      <Text style={{ color: c.foregroundMuted, fontSize: 12, lineHeight: 17 }}>
        {modelHint}
      </Text>
    </View>
  );
}

function MuxModelPillActive({
  agentId,
  openPopover,
}: {
  agentId: string;
  openPopover: PluginComposerPillItemProps["openPopover"];
}) {
  const detail = useMuxAgentDetail(agentId);
  const paseo = usePaseo();
  const foreground = useAppForeground();
  const provider = detail?.provider ?? null;
  const rawModel = detail?.runtimeInfo?.model?.trim() || null;

  useEffect(() => {
    if (!foreground || provider !== "mux-pi" || !rawModel || !paseo?.providers) return;
    void getCatalogFollower(paseo)({ provider, runtimeInfo: { model: rawModel } });
  }, [foreground, paseo, provider, rawModel]);

  const handlePress = useCallback(() => {
    openPopover(MuxModelPopover);
  }, [openPopover]);

  const LIVE_MODEL_PREFIX = "Live: ";
  const fullModelLabel = formatRuntimeModelFullLabel(detail?.runtimeInfo);
  const modelLabel = formatRuntimeModelBadge(
    detail?.runtimeInfo,
    Math.max(1, MAX_RUNTIME_MODEL_BADGE_LENGTH - LIVE_MODEL_PREFIX.length),
  );
  if (!modelLabel || !fullModelLabel) return null;

  const pillLabel = `${LIVE_MODEL_PREFIX}${modelLabel}`;
  return (
    <ComposerPill
      icon="Cpu"
      label={pillLabel}
      title={`Live: ${fullModelLabel}`}
      onPress={handlePress}
    />
  );
}

/**
 * Read-only composer pill showing the active runtime model and thinking level for live Mux chats.
 * Renders without a dropdown arrow and opens `MuxModelPopover` instead of a disabled menu.
 * Exported as a plain function component (never `React.memo`).
 */
export function MuxModelPill({ agentId, workspaceId, openPopover }: PluginComposerPillItemProps) {
  const isLiveMuxAgent = useAgent(agentId, selectIsLiveMuxAgent);
  if (!agentId || !workspaceId || !isLiveMuxAgent) return null;
  return <MuxModelPillActive agentId={agentId} openPopover={openPopover} />;
}

interface ReconnectUiState {
  readonly agentId: string;
  readonly status: "idle" | "reconnecting" | "failed";
  readonly reason: string | null;
}

function MuxReconnectPillActive({ agentId }: { agentId: string }) {
  const detail = useMuxAgentDetail(agentId);
  const paseo = usePaseo();
  const reconnectRpc = useRpc(muxChatReconnectRpc);
  const toast = useOptionalToast();
  const foreground = useAppForeground();
  const shouldShow = needsReconnect(detail);
  const [uiState, setUiState] = useState<ReconnectUiState>({
    agentId,
    status: "idle",
    reason: null,
  });
  const mountedRef = useRef(true);
  const activeAgentRef = useRef(agentId);
  const autoTriggeredForRef = useRef<string | null>(null);
  const toastRef = useRef<ToastApi | null>(toast);
  const prevForegroundRef = useRef(foreground);
  const lastAutoReconnectAtRef = useRef<number | null>(null);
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
        prev.agentId === agentId && prev.status === "idle" && prev.reason === null
          ? prev
          : { agentId, status: "idle", reason: null },
      );
    }
  }, [agentId, shouldShow]);

  const runReconnect = useCallback(
    (force: boolean) => {
      if (force) {
        setUiState({ agentId, status: "reconnecting", reason: null });
      }
      let pending: Promise<unknown> | null = null;
      try {
        if (typeof reconnectRpc === "function") {
          pending = reconnectRpc(force ? { agentId, force: true } : { agentId });
        } else if (typeof paseo?.agents?.ref === "function") {
          const ref = paseo.agents.ref(agentId) as unknown as { reload?: () => Promise<unknown> };
          if (typeof ref?.reload === "function") pending = ref.reload();
        }
      } catch (error) {
        pending = Promise.reject(error);
      }
      const reportFailure = (reason: string) => {
        console.warn(`[mux] Reconnect failed for ${agentId}: ${reason}`);
        if (force && mountedRef.current && activeAgentRef.current === agentId) {
          setUiState({ agentId, status: "failed", reason });
          toastRef.current?.error?.(`Reconnect failed: ${reason}`);
        }
      };
      if (!pending) {
        if (force) reportFailure("reconnect is unavailable");
        return;
      }
      void Promise.resolve(pending).then(
        (result) => {
          if (!force || !mountedRef.current || activeAgentRef.current !== agentId) return;
          const payload =
            result && typeof result === "object"
              ? (result as { reconnected?: unknown; skipped?: unknown; skipReasons?: unknown })
              : null;
          const reconnected = Boolean(Array.isArray(payload?.reconnected) && payload.reconnected.includes(agentId));
          const skipped = Boolean(Array.isArray(payload?.skipped) && payload.skipped.includes(agentId));
          if (skipped && !reconnected) {
            const rawSkipReason =
              payload?.skipReasons && typeof payload.skipReasons === "object" && !Array.isArray(payload.skipReasons)
                ? (payload.skipReasons as Record<string, unknown>)[agentId]
                : undefined;
            reportFailure(formatReconnectSkipReason(rawSkipReason));
            return;
          }
          setUiState({ agentId, status: "idle", reason: null });
        },
        (error) => {
          if (!mountedRef.current || activeAgentRef.current !== agentId) return;
          reportFailure(errorMessage(error));
        },
      );
    },
    [agentId, paseo, reconnectRpc],
  );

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

  const handlePress = useCallback(() => {
    runReconnect(true);
  }, [runReconnect]);

  if (!shouldShow) return null;

  const current = uiState.agentId === agentId ? uiState : { agentId, status: "idle" as const, reason: null };
  const label =
    current.status === "reconnecting"
      ? "Reconnecting…"
      : current.status === "failed"
        ? "Reconnect failed"
        : "Reconnect";
  const title =
    current.status === "reconnecting"
      ? "Reconnecting Mux chat…"
      : current.status === "failed"
        ? `Reconnect failed: ${current.reason ?? "Something went wrong"}. Tap to retry.`
        : "Reconnect Mux chat";

  return (
    <ComposerPill
      icon="RefreshCw"
      label={label}
      title={title}
      disabled={current.status === "reconnecting"}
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
