import type { PluginCleanup } from "@getpaseo/plugin";
import type { PluginClientContext, PluginCommandCapabilities, PluginGlobalCommandContext } from "@getpaseo/plugin/client";
import { buildOverviewFocusParams, OVERVIEW_SCREEN_ID } from "../shared/notifications.js";
import { muxOverviewRpc, muxQuotaRefreshRpc } from "../shared/rpc.js";
import { errorMessage, remoteHostOf } from "./helpers.js";
import { getRegisteredToast, type ToastBridgeApi } from "./toast-bridge.js";
import { blockedAgents, flattenOverview, type FlatAgent } from "./view.js";
import { viewedAgentIds, viewedTerminalIds } from "./viewed-agents.js";

/** Action IDs (strict `/^[a-z][a-z0-9-]*$/` format required by Paseo's client loader). */
export const ACTION_OPEN_MUX = "open-mux";
export const ACTION_JUMP_NEXT_BLOCKED = "jump-next-blocked";
export const ACTION_REFRESH_OVERVIEW = "refresh-overview";
export const ACTION_REFRESH_QUOTA = "refresh-quota";

/** Action scope activated while `MuxOverviewScreen` is mounted and focused. */
export const OVERVIEW_ACTION_SCOPE = "mux-overview";

/** Default keybindings verified collision-free against Paseo's CORE_BINDINGS. */
export const KEYBINDING_OPEN_MUX = "Mod+Shift+M";
export const KEYBINDING_JUMP_NEXT_BLOCKED = "Mod+Shift+J";
export const KEYBINDING_REFRESH_OVERVIEW = "R";
export const KEYBINDING_REFRESH_QUOTA = "Mod+Shift+U";

let lastBlockedTerminalId: string | null = null;
let jumpNonceCounter = 0;
const consumedJumpNonces = new Set<string>();
const MAX_CONSUMED_JUMP_NONCES = 64;

export function lastJumpedBlockedTerminalId(): string | null {
  return lastBlockedTerminalId;
}

export function recordJumpedBlockedTerminalId(terminalId: string | null): void {
  lastBlockedTerminalId = terminalId;
}

export function nextJumpNonce(): string {
  jumpNonceCounter += 1;
  return String(jumpNonceCounter);
}

/**
 * Claims a jump nonce once so navigating back to the overview URL does not re-trigger auto-opening an agent chat.
 */
export function consumeJumpNonce(nonce: string): boolean {
  if (consumedJumpNonces.has(nonce)) return false;
  if (consumedJumpNonces.size >= MAX_CONSUMED_JUMP_NONCES) {
    const oldest = consumedJumpNonces.values().next().value;
    if (oldest !== undefined) consumedJumpNonces.delete(oldest);
  }
  consumedJumpNonces.add(nonce);
  return true;
}

/** Resets module-level jump tracking state (for tests). */
export function resetShortcutState(): void {
  lastBlockedTerminalId = null;
  jumpNonceCounter = 0;
  consumedJumpNonces.clear();
}

/**
 * Deterministically picks the next blocked pane to jump to:
 * - If `lastTerminalId` is still in `blocked`, advances to `(index + 1) % blocked.length`.
 * - Otherwise picks the first blocked pane not currently viewed, falling back to `blocked[0]`.
 */
export function pickNextBlocked(
  blocked: readonly FlatAgent[],
  lastTerminalId: string | null,
  viewedAgents?: ReadonlySet<string>,
  viewedTerminals?: ReadonlySet<string>,
): FlatAgent | null {
  if (blocked.length === 0) return null;
  if (lastTerminalId) {
    const index = blocked.findIndex((item) => item.agent.terminalId === lastTerminalId);
    if (index !== -1) {
      return blocked[(index + 1) % blocked.length]!;
    }
  }
  const isViewed = (item: FlatAgent) =>
    Boolean(
      (item.agent.paseoAgentId && viewedAgents?.has(item.agent.paseoAgentId)) ||
      viewedTerminals?.has(item.agent.terminalId),
    );
  return blocked.find((item) => !isViewed(item)) ?? blocked[0]!;
}

/**
 * Global handler for `jump-next-blocked`: fetches the overview, cycles to the next blocked pane,
 * and opens the Mux overview with focus/jump params (direct-opening local bound chats).
 */
export async function runJumpNextBlockedGlobal(ctx: PluginGlobalCommandContext): Promise<void> {
  let overview: Awaited<ReturnType<typeof ctx.rpc<typeof muxOverviewRpc.input, typeof muxOverviewRpc.output>>>;
  try {
    overview = await ctx.rpc(muxOverviewRpc, {});
  } catch {
    ctx.openScreen({ screenId: OVERVIEW_SCREEN_ID });
    return;
  }
  const blocked = blockedAgents(flattenOverview(overview.workspaces));
  const target = pickNextBlocked(
    blocked,
    lastJumpedBlockedTerminalId(),
    viewedAgentIds(),
    viewedTerminalIds(),
  );
  if (!target) {
    recordJumpedBlockedTerminalId(null);
    ctx.openScreen({ screenId: OVERVIEW_SCREEN_ID });
    return;
  }
  recordJumpedBlockedTerminalId(target.agent.terminalId);
  const canOpenDirect = Boolean(target.agent.paseoAgentId && remoteHostOf(target.agent.terminalId) === null);
  ctx.openScreen({
    screenId: OVERVIEW_SCREEN_ID,
    params: {
      ...buildOverviewFocusParams(target.agent.terminalId, "blocked"),
      ...(canOpenDirect && target.agent.paseoAgentId ? { openAgentId: target.agent.paseoAgentId } : {}),
      jump: nextJumpNonce(),
    },
  });
}

export const DEFAULT_QUOTA_REFRESH_ADAPTER_ID = "agy";
export const DEFAULT_QUOTA_REFRESH_LABEL = "Antigravity";

/**
 * Shared manual quota-refresh runner for the global action, 0.19.x Command Center fallback, and
 * `/refresh-quota` slash command. Never retries or bypasses server cooldown; surfaces brief success
 * feedback and cleaned user-facing error messages via the toast bridge (without leaking RPC protocol metadata).
 */
export async function runQuotaRefresh(
  rpc: PluginCommandCapabilities["rpc"],
  options?: {
    adapterId?: string;
    label?: string;
    toast?: ToastBridgeApi | null;
  },
): Promise<boolean> {
  const adapterId = options?.adapterId ?? DEFAULT_QUOTA_REFRESH_ADAPTER_ID;
  const label = options?.label ?? DEFAULT_QUOTA_REFRESH_LABEL;
  const toast = options?.toast !== undefined ? options.toast : getRegisteredToast();
  try {
    await rpc(muxQuotaRefreshRpc, { adapterId });
    toast?.show(`${label} quota refreshed`, { variant: "success" });
    return true;
  } catch (error) {
    const message = errorMessage(error);
    if (toast) {
      toast.error(message);
    } else {
      console.warn(`[mux] Couldn't refresh ${label} quota: ${message}`);
    }
    return false;
  }
}

/**
 * Registers Mux's actions, keybindings, and Command Center items, degrading cleanly to standalone
 * Command Center entries on older Paseo 0.19.x hosts without `addAction` / `addKeybinding`.
 */
export function registerMuxActionsAndKeybindings(client: PluginClientContext): PluginCleanup[] {
  const cleanups: PluginCleanup[] = [];
  const hasActions = typeof client.addAction === "function";
  const hasKeybindings = typeof client.addKeybinding === "function";

  if (hasActions) {
    // Actions MUST be registered before keybindings and action-backed Command Center items reference them.
    cleanups.push(
      client.addAction({
        id: ACTION_OPEN_MUX,
        title: "Open Mux home",
        icon: "House",
        context: "global",
        run: ({ openScreen }) => openScreen({ screenId: OVERVIEW_SCREEN_ID }),
      }),
      client.addAction({
        id: ACTION_JUMP_NEXT_BLOCKED,
        title: "Jump to next blocked Mux agent",
        icon: "CircleAlert",
        context: "global",
        run: runJumpNextBlockedGlobal,
      }),
      client.addAction({
        id: ACTION_REFRESH_OVERVIEW,
        title: "Refresh Mux overview",
        icon: "RefreshCw",
        context: "global",
      }),
      client.addAction({
        id: ACTION_REFRESH_QUOTA,
        title: "Refresh Antigravity quota",
        icon: "Gauge",
        context: "global",
        run: async ({ rpc }) => {
          await runQuotaRefresh(rpc);
        },
      }),
    );

    if (hasKeybindings) {
      cleanups.push(
        client.addKeybinding({
          action: ACTION_OPEN_MUX,
          combo: KEYBINDING_OPEN_MUX,
        }),
        client.addKeybinding({
          action: ACTION_JUMP_NEXT_BLOCKED,
          combo: KEYBINDING_JUMP_NEXT_BLOCKED,
        }),
        client.addKeybinding({
          action: ACTION_REFRESH_OVERVIEW,
          combo: KEYBINDING_REFRESH_OVERVIEW,
          when: { scope: OVERVIEW_ACTION_SCOPE },
        }),
        client.addKeybinding({
          action: ACTION_REFRESH_QUOTA,
          combo: KEYBINDING_REFRESH_QUOTA,
        }),
      );
    }

    cleanups.push(
      client.addCommandCenterItem({
        id: "open-mux",
        action: ACTION_OPEN_MUX,
        keywords: ["mux", "herdr-core", "rex", "tmux", "home", "agents", "claude", "codex", "agy", "pi", "chats", "workspaces", "panes"],
      }),
      client.addCommandCenterItem({
        id: "mux-next-blocked",
        action: ACTION_JUMP_NEXT_BLOCKED,
        keywords: ["mux", "blocked", "approval", "attention", "needs", "next", "jump"],
      }),
      client.addCommandCenterItem({
        id: "mux-refresh",
        action: ACTION_REFRESH_OVERVIEW,
        keywords: ["mux", "refresh", "reload", "overview", "panes"],
      }),
      client.addCommandCenterItem({
        id: "mux-refresh-agy-quota",
        action: ACTION_REFRESH_QUOTA,
        keywords: ["mux", "quota", "usage", "antigravity", "agy", "limit", "refresh"],
      }),
    );
    return cleanups;
  }

  // Fallback for Paseo 0.19.x hosts without native actions/keybindings.
  cleanups.push(
    client.addCommandCenterItem({
      id: "open-mux",
      title: "Open Mux home",
      icon: "House",
      keywords: ["mux", "herdr-core", "rex", "tmux", "home", "agents", "claude", "codex", "agy", "pi", "chats", "workspaces", "panes"],
      context: "global",
      onSelect: ({ openScreen }) => openScreen({ screenId: OVERVIEW_SCREEN_ID }),
    }),
    client.addCommandCenterItem({
      id: "mux-refresh-agy-quota",
      title: "Refresh Antigravity quota",
      icon: "Gauge",
      keywords: ["mux", "quota", "usage", "antigravity", "agy", "limit", "refresh"],
      context: "global",
      onSelect: async ({ rpc }) => {
        await runQuotaRefresh(rpc);
      },
    }),
  );
  return cleanups;
}
