import { useCallback, useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import * as PaseoClient from "@getpaseo/plugin/client";
import {
  useAgent,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import { ComposerPill, Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import {
  muxPendingSteersSub,
  type PendingSteersSnapshot,
} from "../shared/pending-steers.js";
import { monoFontFamily, paletteFor, SPACE } from "./ui/styles.js";

export const PASEO_QUEUE_TIP =
  "Tip: Set Paseo Settings → Send behavior to Queue (or press Cmd/Ctrl+Enter) to queue messages in Paseo instead.";

export const PENDING_STEERS_SUBTITLE =
  "Waiting for the current step to finish before the agent processes these messages.";

/**
 * Matches `MuxChatViewer`: only unarchived `mux-*` chats mount the active subscription
 * component, keeping zero hook/network overhead on non-Mux and archived chats.
 */
const selectIsLiveMuxAgent = (agent: { provider: string; archivedAt?: string | null }): boolean =>
  typeof agent.provider === "string" && agent.provider.startsWith("mux-") && !agent.archivedAt;

type UseSubscriptionFn = typeof PaseoClient.useSubscription;

function getUseSubscription(): UseSubscriptionFn | undefined {
  const candidate = (PaseoClient as Partial<typeof PaseoClient>).useSubscription;
  return typeof candidate === "function" ? candidate : undefined;
}

export function formatPendingSteersPillLabel(count: number): string {
  return `Queued (${count})`;
}

export function formatPendingSteersPillTooltip(count: number, harnessLabel: string | null): string {
  const target = harnessLabel?.trim() || "terminal";
  return `${count} ${count === 1 ? "message" : "messages"} queued in ${target}`;
}

export function formatPendingSteersHeader(count: number, harnessLabel: string | null): string {
  const target = harnessLabel?.trim() || "terminal";
  return `Queued in ${target} (${count})`;
}

export function formatPendingSteerPreview(text: string): string {
  return text.replace(/\r\n?/g, "\n").trim();
}

// Per-agent live snapshot store shared between `MuxPendingSteersPillActive` (which owns the
// single daemon subscription) and `PendingSteersPopover` (passed as a stable component to
// `openPopover`, so the open popover stays live-updated as steers arrive or drain without
// opening a second subscription).
const snapshotsByAgent = new Map<string, PendingSteersSnapshot>();
const mountCountsByAgent = new Map<string, number>();
const listenersByAgent = new Map<string, Set<() => void>>();

function notifyAgentListeners(agentId: string): void {
  const set = listenersByAgent.get(agentId);
  if (!set) return;
  for (const listener of set) listener();
}

function acquireAgentStore(agentId: string): () => void {
  mountCountsByAgent.set(agentId, (mountCountsByAgent.get(agentId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (mountCountsByAgent.get(agentId) ?? 1) - 1;
    if (next > 0) {
      mountCountsByAgent.set(agentId, next);
    } else {
      mountCountsByAgent.delete(agentId);
      if (snapshotsByAgent.delete(agentId)) notifyAgentListeners(agentId);
    }
  };
}

function setAgentSnapshot(agentId: string, next: PendingSteersSnapshot | null): void {
  if (next === null) {
    if (snapshotsByAgent.delete(agentId)) notifyAgentListeners(agentId);
    return;
  }
  snapshotsByAgent.set(agentId, next);
  notifyAgentListeners(agentId);
}

function getAgentSnapshot(agentId: string): PendingSteersSnapshot | null {
  return snapshotsByAgent.get(agentId) ?? null;
}

function subscribeAgentSnapshot(agentId: string, listener: () => void): () => void {
  let set = listenersByAgent.get(agentId);
  if (!set) {
    set = new Set();
    listenersByAgent.set(agentId, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) listenersByAgent.delete(agentId);
  };
}

function usePendingSteersStoreSnapshot(agentId: string): PendingSteersSnapshot | null {
  const [snapshot, setSnapshot] = useState<PendingSteersSnapshot | null>(() => getAgentSnapshot(agentId));
  useEffect(() => {
    setSnapshot(getAgentSnapshot(agentId));
    return subscribeAgentSnapshot(agentId, () => {
      setSnapshot(getAgentSnapshot(agentId));
    });
  }, [agentId]);
  return snapshot && snapshot.agentId === agentId ? snapshot : null;
}

export function PendingSteersPopover({ agentId, theme, layout }: PluginComposerPillPopoverProps) {
  const snapshot = usePendingSteersStoreSnapshot(agentId);
  const compact = layout.compact;
  const c = theme.colors;
  const palette = paletteFor(theme);
  const items = snapshot?.items ?? [];
  const harnessLabel = snapshot?.harnessLabel ?? null;
  const terminalEditHint = snapshot?.terminalEditHint?.trim() || null;
  const headerText = formatPendingSteersHeader(items.length, harnessLabel);
  const monoFont = monoFontFamily();

  return (
    <View
      style={{
        padding: SPACE.md,
        gap: SPACE.sm,
        width: compact ? "100%" : 340,
        maxWidth: "100%",
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name="Clock" size={14} color={palette.statusWarning} />
        <Text
          accessibilityRole="header"
          numberOfLines={1}
          style={{ color: c.foreground, fontSize: 14, fontWeight: "600", flex: 1, minWidth: 0 }}
        >
          {headerText}
        </Text>
      </View>

      {items.length > 0 ? (
        <>
          <Text style={{ color: c.foregroundMuted, fontSize: 12, lineHeight: 17 }}>
            {PENDING_STEERS_SUBTITLE}
          </Text>
          <ScrollView
            style={{ maxHeight: compact ? 260 : 240 }}
            contentContainerStyle={{ gap: SPACE.xs }}
          >
            {items.map((item, index) => (
              <View
                key={item.id}
                style={{
                  flexDirection: "row",
                  alignItems: "flex-start",
                  gap: SPACE.sm,
                  backgroundColor: c.surface1,
                  borderColor: c.border,
                  borderWidth: 1,
                  borderRadius: 8,
                  paddingHorizontal: SPACE.sm,
                  paddingVertical: SPACE.sm,
                }}
              >
                <View
                  style={{
                    backgroundColor: palette.warningTint,
                    borderRadius: 9999,
                    paddingHorizontal: 6,
                    paddingVertical: 2,
                    flexShrink: 0,
                  }}
                >
                  <Text
                    style={{
                      color: palette.statusWarning,
                      fontSize: 11,
                      fontWeight: "600",
                      fontFamily: monoFont,
                    }}
                  >
                    {`#${index + 1}`}
                  </Text>
                </View>
                <Text
                  numberOfLines={4}
                  selectable
                  style={{ color: c.foreground, fontSize: 13, lineHeight: 18, flex: 1, minWidth: 0 }}
                >
                  {formatPendingSteerPreview(item.text)}
                </Text>
              </View>
            ))}
          </ScrollView>
        </>
      ) : (
        <Text style={{ color: c.foregroundMuted, fontSize: 13, lineHeight: 18 }}>
          No messages currently queued.
        </Text>
      )}

      <View style={{ borderTopWidth: 1, borderTopColor: c.border, paddingTop: SPACE.sm, gap: SPACE.xs }}>
        {terminalEditHint ? (
          <View
            style={{
              backgroundColor: c.surface2,
              borderColor: c.border,
              borderWidth: 1,
              borderRadius: 8,
              paddingHorizontal: SPACE.sm,
              paddingVertical: 6,
            }}
          >
            <Text style={{ color: c.foreground, fontSize: 12, lineHeight: 17 }}>
              {terminalEditHint}
            </Text>
          </View>
        ) : null}
        <Text style={{ color: c.foregroundMuted, fontSize: 12, lineHeight: 17 }}>
          {PASEO_QUEUE_TIP}
        </Text>
      </View>
    </View>
  );
}

/**
 * Inner subscriber mounted only for unarchived `mux-*` chats when `useSubscription` is available.
 */
function MuxPendingSteersPillActive({
  agentId,
  openPopover,
  useSubscription,
}: {
  agentId: string;
  openPopover: PluginComposerPillItemProps["openPopover"];
  useSubscription: UseSubscriptionFn;
}) {
  const [snapshot, setSnapshot] = useState<PendingSteersSnapshot | null>(null);
  const subInput = useMemo(() => ({ agentId }), [agentId]);

  const onEvent = useCallback(
    (next: PendingSteersSnapshot) => {
      if (!next || next.agentId !== agentId) return;
      setSnapshot(next);
      setAgentSnapshot(agentId, next);
    },
    [agentId],
  );

  const subState = useSubscription(muxPendingSteersSub, subInput, onEvent);
  const subscriptionInactive = subState?.status === "error" || subState?.status === "closed";

  useEffect(() => {
    setSnapshot((prev) => (prev && prev.agentId === agentId ? prev : null));
    return acquireAgentStore(agentId);
  }, [agentId]);

  useEffect(() => {
    if (!subscriptionInactive) return;
    setSnapshot(null);
    setAgentSnapshot(agentId, null);
  }, [agentId, subscriptionInactive]);

  const handlePress = useCallback(() => {
    openPopover(PendingSteersPopover);
  }, [openPopover]);

  const activeSnapshot = snapshot && snapshot.agentId === agentId ? snapshot : null;
  if (subscriptionInactive || !activeSnapshot || activeSnapshot.items.length === 0) {
    return null;
  }

  const count = activeSnapshot.items.length;
  return (
    <ComposerPill
      icon="Clock"
      label={formatPendingSteersPillLabel(count)}
      title={formatPendingSteersPillTooltip(count, activeSnapshot.harnessLabel)}
      onPress={handlePress}
    />
  );
}

/**
 * Composer pill showing messages queued in a live Mux terminal harness (e.g. Pi steer queue)
 * while the agent is mid-step. Exported as a plain function component (never `React.memo`)
 * because Paseo's client loader requires `typeof Component === "function"`.
 */
export function MuxPendingSteersPill({ agentId, openPopover }: PluginComposerPillItemProps) {
  const isLiveMuxAgent = useAgent(agentId, selectIsLiveMuxAgent);
  const useSubscription = getUseSubscription();
  if (!agentId || !isLiveMuxAgent || !useSubscription) return null;
  return (
    <MuxPendingSteersPillActive
      agentId={agentId}
      openPopover={openPopover}
      useSubscription={useSubscription}
    />
  );
}
