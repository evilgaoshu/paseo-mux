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
import { muxChatReconnectRpc, type ReconnectSkipReason } from "../shared/rpc.js";
import { NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import { errorMessage, OVERVIEW_SCREEN_ID } from "./helpers.js";
import { createCatalogFollower } from "./catalog.js";
import { monoFontFamily, SPACE } from "./ui/styles.js";
import { useRegisterToast } from "./ui/toast-hook.js";

export interface RuntimeModelInfo {
  readonly model?: string | null;
  readonly thinkingOptionId?: string | null;
}

export function formatRuntimeModelBadge(runtimeInfo: RuntimeModelInfo | null | undefined): string | null {
  const rawModel = runtimeInfo?.model?.trim();
  if (!rawModel || rawModel === NATIVE_DEFAULT_MODEL) return null;
  const slash = rawModel.lastIndexOf("/");
  const shortModel = slash >= 0 ? rawModel.slice(slash + 1) : rawModel;
  if (!shortModel) return null;
  const thinking = runtimeInfo?.thinkingOptionId?.trim();
  if (!thinking || thinking === "off") return shortModel;
  // Avoid duplicating a thinking suffix already embedded in the model id (e.g. `gemini-4-neon-high`).
  if (shortModel.toLowerCase().endsWith(`-${thinking.toLowerCase()}`)) return shortModel;
  return `${shortModel} · ${thinking}`;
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

interface AgentSnapshotLike {
  readonly id?: string;
  readonly provider: string;
  readonly status?: string | null;
  readonly archivedAt?: string | null;
  readonly lastError?: string | null;
  readonly runtimeInfo?: RuntimeModelInfo | null;
}

interface MuxAgentDetail {
  readonly agentId: string;
  readonly provider: string;
  readonly status: string | null;
  readonly archivedAt: string | null;
  readonly lastError: string | null;
  readonly runtimeInfo: RuntimeModelInfo | null;
}

interface AgentDetailEntry {
  mountCount: number;
  detail: MuxAgentDetail | null;
  listeners: Set<() => void>;
  inFlight: boolean;
  pendingRefresh: boolean;
  lastTrigger: unknown;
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
    runtimeInfo,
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
    (a.runtimeInfo?.model ?? null) === (b.runtimeInfo?.model ?? null) &&
    (a.runtimeInfo?.thinkingOptionId ?? null) === (b.runtimeInfo?.thinkingOptionId ?? null)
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

function requestAgentDetailRefresh(agentId: string, paseo: PluginPaseoApi | null, trigger: unknown): void {
  const entry = entriesByAgent.get(agentId);
  if (!entry || !paseo || typeof paseo.agents?.ref !== "function") return;
  if (entry.lastTrigger === trigger) return;
  entry.lastTrigger = trigger;
  entry.lastPaseo = paseo;
  if (entry.inFlight) {
    entry.pendingRefresh = true;
    return;
  }

  const run = (activePaseo: PluginPaseoApi) => {
    const ref = activePaseo.agents.ref(agentId);
    if (typeof ref?.refresh !== "function") return;
    entry.inFlight = true;
    entry.pendingRefresh = false;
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
        if (entriesByAgent.get(agentId) === entry && entry.pendingRefresh && entry.lastPaseo) {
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
  const [fetched, setFetched] = useState<MuxAgentDetail | null>(() => readAgentDetail(agentId));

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
    if (!snapshot || !selectIsLiveMuxAgent(snapshot)) return;
    // Skip redundant refresh if a future host already supplies both fields on `useAgent`.
    if (snapshot.runtimeInfo !== undefined && snapshot.lastError !== undefined) return;
    requestAgentDetailRefresh(agentId, paseo, snapshot);
  }, [agentId, paseo, snapshot]);

  if (!snapshot || !selectIsLiveMuxAgent(snapshot)) return null;
  const activeFetched = fetched && fetched.agentId === agentId ? fetched : null;
  const archivedAt = snapshot.archivedAt ?? activeFetched?.archivedAt ?? null;
  if (archivedAt) return null;
  return {
    agentId,
    provider: snapshot.provider,
    status: snapshot.status ?? activeFetched?.status ?? null,
    archivedAt: null,
    lastError: snapshot.lastError !== undefined ? (snapshot.lastError ?? null) : (activeFetched?.lastError ?? null),
    runtimeInfo:
      snapshot.runtimeInfo !== undefined ? (snapshot.runtimeInfo ?? null) : (activeFetched?.runtimeInfo ?? null),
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

/**
 * Read-only model & thinking info popover opened from `MuxModelPill`.
 * Displays the full model id and thinking level without looking like a picker or disabled menu.
 */
export function MuxModelPopover({ agentId, theme }: PluginComposerPillPopoverProps) {
  const detail = useMuxAgentDetail(agentId);
  const c = theme.colors;
  const monoFont = monoFontFamily();
  const model = detail?.runtimeInfo?.model?.trim() || null;
  const thinking = detail?.runtimeInfo?.thinkingOptionId?.trim() || null;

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
          Active model
        </Text>
      </View>

      {model ? (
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
          {thinking ? (
            <View style={{ gap: 2, borderTopWidth: 1, borderTopColor: c.border, paddingTop: SPACE.sm }}>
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
        </View>
      ) : (
        <Text style={{ color: c.foregroundMuted, fontSize: 13, lineHeight: 18 }}>
          No active model reported.
        </Text>
      )}

      <Text style={{ color: c.foregroundMuted, fontSize: 12, lineHeight: 17 }}>
        Reported by the active terminal session. Use Paseo&apos;s model picker to change models.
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
  const provider = detail?.provider ?? null;
  const rawModel = detail?.runtimeInfo?.model?.trim() || null;

  useEffect(() => {
    if (provider !== "mux-pi" || !rawModel || !paseo?.providers) return;
    void getCatalogFollower(paseo)({ provider, runtimeInfo: { model: rawModel } });
  }, [paseo, provider, rawModel]);

  const handlePress = useCallback(() => {
    openPopover(MuxModelPopover);
  }, [openPopover]);

  const modelLabel = formatRuntimeModelBadge(detail?.runtimeInfo);
  if (!modelLabel) return null;

  return (
    <ComposerPill
      icon="Cpu"
      label={modelLabel}
      title={`Active model: ${modelLabel}`}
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

  // Trigger one non-forced reconnect when a visible Mux chat enters error / closed-with-lastError.
  useEffect(() => {
    if (!shouldShow) return;
    if (autoTriggeredForRef.current === agentId) return;
    autoTriggeredForRef.current = agentId;
    runReconnect(false);
  }, [agentId, shouldShow, runReconnect]);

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
