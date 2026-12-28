import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import * as PaseoClient from "@getpaseo/plugin/client";
import {
  useAgent,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  type PluginPaseoApi,
} from "@getpaseo/plugin/client";
import * as PaseoUi from "@getpaseo/plugin/client/ui";
import { ComposerPill, Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import {
  muxPendingSteersSub,
  type PendingSteersSnapshot,
} from "../shared/pending-steers.js";
import { boundTerminalIdOf, remoteHostOf, type RemoteAgentSnapshot } from "../shared/remote.js";
import { muxFoldersSuggestRpc } from "../shared/rpc.js";
import {
  herdrCoreClientAttachSpec,
  openMuxTerminal,
  tmuxClientAttachSpec,
  type ResolveHome,
} from "./actions.js";
import { errorMessage, OVERVIEW_SCREEN_ID } from "./helpers.js";
import { backendLabel, backendOf } from "./helpers-backend.js";
import { SendNowAction } from "./send-now-action.js";
import { focusWorkspaceTerminal } from "./terminal-focus.js";
import { HIT, monoFontFamily, paletteFor, SPACE, type WebPressableState } from "./ui/styles.js";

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
type UseAgentFn = typeof PaseoClient.useAgent;
type UseWorkspaceFn = typeof PaseoClient.useWorkspace;
type UsePaseoFn = typeof PaseoClient.usePaseo;
type UseRpcFn = typeof PaseoClient.useRpc;
type UseToastFn = typeof PaseoUi.useToast;
type CopyTextFn = typeof PaseoUi.copyText;
type ToastApi = ReturnType<UseToastFn>;
type SuggestFoldersFn = (input: { query: string }) => Promise<{ resolved: string | null }>;

function getUseSubscription(): UseSubscriptionFn | undefined {
  const candidate = (PaseoClient as Partial<typeof PaseoClient>).useSubscription;
  return typeof candidate === "function" ? candidate : undefined;
}

function getUseAgent(): UseAgentFn | undefined {
  const candidate = (PaseoClient as Partial<typeof PaseoClient>).useAgent;
  return typeof candidate === "function" ? candidate : undefined;
}

function getUseWorkspace(): UseWorkspaceFn | undefined {
  const candidate = (PaseoClient as Partial<typeof PaseoClient>).useWorkspace;
  return typeof candidate === "function" ? candidate : undefined;
}

function getUsePaseo(): UsePaseoFn | undefined {
  const candidate = (PaseoClient as Partial<typeof PaseoClient>).usePaseo;
  return typeof candidate === "function" ? candidate : undefined;
}

function getUseRpc(): UseRpcFn | undefined {
  const candidate = (PaseoClient as Partial<typeof PaseoClient>).useRpc;
  return typeof candidate === "function" ? candidate : undefined;
}

function getUseToast(): UseToastFn | undefined {
  const candidate = (PaseoUi as Partial<typeof PaseoUi>).useToast;
  return typeof candidate === "function" ? candidate : undefined;
}

function getCopyText(): CopyTextFn | undefined {
  const candidate = (PaseoUi as Partial<typeof PaseoUi>).copyText;
  return typeof candidate === "function" ? candidate : undefined;
}

const noopUseAgent = (_agentId: string): AgentRefSnapshot | null => null;
const noopUseWorkspace = (_workspaceId: string): { readonly cwd?: string | null } | null => null;
const noopUsePaseo = (): PluginPaseoApi | null => null;
const noopUseRpc = (): null => null;
const noopUseToast = (): ToastApi | null => null;

function useOptionalAgent(agentId: string): AgentRefSnapshot | null {
  const hook = getUseAgent();
  return (hook ? hook(agentId) : noopUseAgent(agentId)) as AgentRefSnapshot | null;
}

function useOptionalWorkspace(workspaceId: string): { readonly cwd?: string | null } | null {
  const hook = getUseWorkspace();
  return (hook ? hook(workspaceId) : noopUseWorkspace(workspaceId)) as { readonly cwd?: string | null } | null;
}

function useOptionalPaseo(): PluginPaseoApi | null {
  const hook = getUsePaseo() ?? noopUsePaseo;
  return hook();
}

function useOptionalSuggestFolders(): SuggestFoldersFn | null {
  const hook = getUseRpc();
  const rpc = (hook ?? noopUseRpc)(muxFoldersSuggestRpc);
  return typeof rpc === "function" ? (rpc as SuggestFoldersFn) : null;
}

function useOptionalToast(): ToastApi | null {
  const hook = getUseToast() ?? noopUseToast;
  return hook();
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

/** Joins all queued messages into one copyable clipboard string. */
export function formatPendingSteersCopyAll(items: readonly { readonly text: string }[]): string {
  return items
    .map((item) => formatPendingSteerPreview(item.text))
    .filter(Boolean)
    .join("\n\n");
}

export type PendingSteersTerminalAction =
  | {
      readonly mode: "attach";
      readonly terminalId: string;
      readonly cwd: string | null;
      readonly remote: boolean;
      readonly label: "Open in terminal";
    }
  | {
      readonly mode: "overview";
      readonly terminalId: string;
      readonly label: "Open in Mux";
    }
  | null;

/**
 * Resolves the jump-to-terminal footer action for a bound Mux chat:
 * - `"attach"` (`Open in terminal`) for attachable `hc:` / `tmux:` panes when the workspace can be opened
 *   (and `cwd` is known locally, or home resolution is available for remote `hc:` panes).
 * - `"overview"` (`Open in Mux`) fallback when direct attach is unsupported (e.g. `rex:`, missing local `cwd`,
 *   or unavailable workspace open) and `openScreen` is available.
 */
export function resolvePendingSteersTerminalAction(opts: {
  readonly terminalId: string | null;
  readonly cwd: string | null;
  readonly canOpenWorkspace: boolean;
  readonly canResolveHome: boolean;
  readonly canOpenScreen: boolean;
}): PendingSteersTerminalAction {
  const terminalId = opts.terminalId?.trim() || null;
  if (!terminalId) return null;
  const remote = remoteHostOf(terminalId) !== null;
  const attachSpec = terminalId.startsWith("hc:")
    ? herdrCoreClientAttachSpec(terminalId)
    : terminalId.startsWith("tmux:")
      ? tmuxClientAttachSpec(terminalId)
      : null;
  const trimmedCwd = opts.cwd?.trim() || null;
  const canAttach =
    Boolean(attachSpec) &&
    opts.canOpenWorkspace &&
    (remote ? opts.canResolveHome : Boolean(trimmedCwd));
  if (canAttach) {
    return {
      mode: "attach",
      terminalId,
      cwd: trimmedCwd,
      remote,
      label: "Open in terminal",
    };
  }
  if (opts.canOpenScreen) {
    return {
      mode: "overview",
      terminalId,
      label: "Open in Mux",
    };
  }
  return null;
}

interface AgentRefSnapshot extends RemoteAgentSnapshot {
  readonly cwd?: string | null;
}

function readBoundTerminalContext(
  paseo: PluginPaseoApi | null,
  agentId: string,
  workspaceId: string,
  liveAgent?: AgentRefSnapshot | null,
  liveWorkspace?: { readonly cwd?: string | null } | null,
): { readonly terminalId: string | null; readonly cwd: string | null } {
  const hookTerminalId = boundTerminalIdOf(liveAgent);
  const hookAgentCwd =
    typeof liveAgent?.cwd === "string" && liveAgent.cwd.trim() ? liveAgent.cwd.trim() : null;
  const hookWorkspaceCwd =
    typeof liveWorkspace?.cwd === "string" && liveWorkspace.cwd.trim() ? liveWorkspace.cwd.trim() : null;
  if (hookTerminalId) {
    return { terminalId: hookTerminalId, cwd: hookAgentCwd ?? hookWorkspaceCwd };
  }
  if (!paseo) return { terminalId: null, cwd: hookAgentCwd ?? hookWorkspaceCwd };
  let agentSnapshot: AgentRefSnapshot | null = null;
  try {
    const ref = (
      paseo as {
        agents?: {
          ref?: (id: string) => { current?: () => AgentRefSnapshot | null };
        };
      }
    )?.agents?.ref?.(agentId);
    agentSnapshot = typeof ref?.current === "function" ? ref.current() : null;
  } catch {
    agentSnapshot = null;
  }
  const terminalId = boundTerminalIdOf(agentSnapshot);
  const agentCwd =
    typeof agentSnapshot?.cwd === "string" && agentSnapshot.cwd.trim() ? agentSnapshot.cwd.trim() : hookAgentCwd;
  if (agentCwd) return { terminalId, cwd: agentCwd };

  let workspaceCwd: string | null = hookWorkspaceCwd;
  if (!workspaceCwd) {
    try {
      const wsRef = (
        paseo as {
          workspaces?: {
            ref?: (id: string) => { current?: () => { cwd?: string | null } | null };
          };
        }
      )?.workspaces?.ref?.(workspaceId);
      const wsSnap = typeof wsRef?.current === "function" ? wsRef.current() : null;
      workspaceCwd = typeof wsSnap?.cwd === "string" && wsSnap.cwd.trim() ? wsSnap.cwd.trim() : null;
    } catch {
      workspaceCwd = null;
    }
  }
  return { terminalId, cwd: workspaceCwd };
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

export function PendingSteersPopover({
  agentId,
  workspaceId,
  theme,
  layout,
  close,
  openScreen,
}: PluginComposerPillPopoverProps) {
  const snapshot = usePendingSteersStoreSnapshot(agentId);
  const liveAgent = useOptionalAgent(agentId);
  const liveWorkspace = useOptionalWorkspace(workspaceId);
  const paseo = useOptionalPaseo();
  const suggestFolders = useOptionalSuggestFolders();
  const toast = useOptionalToast();
  const [openingTerminal, setOpeningTerminal] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const compact = Boolean(layout?.compact);
  const c = theme.colors;
  const palette = paletteFor(theme);
  const items = snapshot?.items ?? [];
  const harnessLabel = snapshot?.harnessLabel ?? null;
  const terminalEditHint = snapshot?.terminalEditHint?.trim() || null;
  const headerText = formatPendingSteersHeader(items.length, harnessLabel);
  const monoFont = monoFontFamily();

  const boundContext = readBoundTerminalContext(paseo, agentId, workspaceId, liveAgent, liveWorkspace);
  const terminalAction = resolvePendingSteersTerminalAction({
    terminalId: boundContext.terminalId,
    cwd: boundContext.cwd,
    canOpenWorkspace: typeof paseo?.workspaces?.open === "function",
    canResolveHome: typeof suggestFolders === "function",
    canOpenScreen: typeof openScreen === "function",
  });

  const focusRingStyle = useMemo(
    () => ({
      outlineWidth: 2,
      outlineStyle: "solid" as const,
      outlineColor: palette.borderFocus,
      outlineOffset: 1,
    }),
    [palette.borderFocus],
  );

  const handleCopy = useCallback(
    async (text: string, doneMessage: string) => {
      const copyFn = getCopyText();
      if (!copyFn) {
        const msg = "Couldn't copy. Select the text instead.";
        if (toast?.error) toast.error(msg);
        else if (mountedRef.current) setActionError(msg);
        return;
      }
      try {
        await copyFn(text);
        if (mountedRef.current) setActionError(null);
        toast?.show?.(doneMessage, { variant: "success" });
      } catch {
        const msg = "Couldn't copy. Select the text instead.";
        if (toast?.error) toast.error(msg);
        else if (mountedRef.current) setActionError(msg);
      }
    },
    [toast],
  );

  const handleCopyAll = useCallback(() => {
    void handleCopy(formatPendingSteersCopyAll(items), `Copied ${items.length} queued messages`);
  }, [handleCopy, items]);

  const handleOpenTerminal = useCallback(async () => {
    if (!terminalAction || openingTerminal) return;
    if (terminalAction.mode === "overview") {
      openScreen({ screenId: OVERVIEW_SCREEN_ID, params: { focus: terminalAction.terminalId } });
      close();
      return;
    }
    if (!paseo) return;
    setOpeningTerminal(true);
    setActionError(null);
    const resolveHome: ResolveHome | undefined = suggestFolders
      ? async (folder) => (await suggestFolders({ query: folder })).resolved
      : undefined;
    const targetName = `${backendLabel(backendOf({ terminalId: terminalAction.terminalId }))}: ${harnessLabel?.trim() || "Terminal"}`;
    try {
      const opened = await openMuxTerminal(
        paseo,
        {
          cwd: terminalAction.cwd,
          attach: null,
          name: targetName,
          terminalId: terminalAction.terminalId,
        },
        resolveHome,
      );
      focusWorkspaceTerminal(opened.workspaceId, opened.terminalId);
      close();
    } catch (error) {
      const msg = errorMessage(error);
      if (toast?.error) toast.error(msg);
      else if (mountedRef.current) setActionError(msg);
    } finally {
      if (mountedRef.current) setOpeningTerminal(false);
    }
  }, [close, harnessLabel, openScreen, openingTerminal, paseo, suggestFolders, terminalAction, toast]);

  const showCopyAll = items.length > 1;
  const showFooterActions = showCopyAll || terminalAction !== null;

  return (
    <View
      style={{
        padding: SPACE.md,
        gap: SPACE.sm,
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
            {items.map((item, index) => {
              const previewText = formatPendingSteerPreview(item.text);
              const itemNumber = index + 1;
              return (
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
                    paddingLeft: SPACE.sm,
                    paddingRight: compact ? SPACE.xs : SPACE.sm,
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
                      {`#${itemNumber}`}
                    </Text>
                  </View>
                  <Text
                    numberOfLines={4}
                    selectable
                    style={{ color: c.foreground, fontSize: 13, lineHeight: 18, flex: 1, minWidth: 0 }}
                  >
                    {previewText}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Copy queued message #${itemNumber}`}
                    hitSlop={compact ? undefined : 6}
                    onPress={() => {
                      void handleCopy(previewText, `Copied queued message #${itemNumber}`);
                    }}
                    style={({ pressed, hovered, focused }: WebPressableState) => [
                      {
                        minWidth: compact ? HIT : 28,
                        minHeight: compact ? HIT : 28,
                        alignItems: "center",
                        justifyContent: "center",
                        borderRadius: 6,
                        flexShrink: 0,
                      },
                      hovered && !pressed && { backgroundColor: palette.hoverSurface },
                      focused && focusRingStyle,
                      pressed && { opacity: 0.75 },
                    ]}
                  >
                    <View accessibilityElementsHidden importantForAccessibility="no">
                      <Icon name="Copy" size={14} color={c.foregroundMuted} />
                    </View>
                  </Pressable>
                </View>
              );
            })}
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
        {snapshot?.canSendNow && items.length > 0 ? (
          <SendNowAction key={agentId} agentId={agentId} theme={theme} compact={compact} />
        ) : null}
        {showFooterActions ? (
          <View
            style={
              compact
                ? { flexDirection: "column", gap: SPACE.xs, alignItems: "stretch" }
                : { flexDirection: "row", flexWrap: "wrap", gap: SPACE.xs, alignItems: "center" }
            }
          >
            {terminalAction ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={terminalAction.label}
                accessibilityState={{ disabled: openingTerminal, busy: openingTerminal }}
                aria-busy={openingTerminal}
                disabled={openingTerminal}
                onPress={() => {
                  void handleOpenTerminal();
                }}
                style={({ pressed, hovered, focused }: WebPressableState) => [
                  {
                    minHeight: compact ? HIT : 32,
                    paddingHorizontal: SPACE.md,
                    borderRadius: 9999,
                    borderWidth: 1,
                    borderColor: "transparent",
                    backgroundColor: palette.accentTint,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 6,
                  },
                  hovered && !openingTerminal && { opacity: 0.92 },
                  focused && !openingTerminal && focusRingStyle,
                  pressed && !openingTerminal && { opacity: 0.8 },
                  openingTerminal && { opacity: 0.5 },
                ]}
              >
                <View accessibilityElementsHidden importantForAccessibility="no">
                  <Icon
                    name={terminalAction.mode === "attach" ? "Terminal" : "SquareTerminal"}
                    size={13}
                    color={palette.readableAccent}
                  />
                </View>
                <Text style={{ color: palette.readableAccent, fontSize: 12, fontWeight: "600" }} numberOfLines={1}>
                  {openingTerminal ? "Opening…" : terminalAction.label}
                </Text>
              </Pressable>
            ) : null}
            {showCopyAll ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Copy all queued messages"
                onPress={handleCopyAll}
                style={({ pressed, hovered, focused }: WebPressableState) => [
                  {
                    minHeight: compact ? HIT : 32,
                    paddingHorizontal: SPACE.md,
                    borderRadius: 9999,
                    borderWidth: 1,
                    borderColor: palette.pillBorder,
                    backgroundColor: palette.surface3,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 6,
                  },
                  hovered && { opacity: 0.92 },
                  focused && focusRingStyle,
                  pressed && { opacity: 0.8 },
                ]}
              >
                <View accessibilityElementsHidden importantForAccessibility="no">
                  <Icon name="Copy" size={13} color={c.foreground} />
                </View>
                <Text style={{ color: c.foreground, fontSize: 12, fontWeight: "500" }} numberOfLines={1}>
                  Copy all
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
        {actionError ? (
          <Text accessibilityRole="alert" style={{ color: palette.statusDanger, fontSize: 12, lineHeight: 17 }}>
            {actionError}
          </Text>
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
