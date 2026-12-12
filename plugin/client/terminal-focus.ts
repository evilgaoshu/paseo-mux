import type { PluginScreenProps, PluginWorkspaceLayout, PluginWorkspaceLayoutState } from "@getpaseo/plugin/client";

type Navigation = PluginScreenProps["navigation"];

/** Paseo's built-in terminal panel ID in `PluginWorkspaceLayout`. */
export const TERMINAL_PANEL_ID = "paseo/terminal";

/**
 * Maximum time to watch for Paseo's workspace tab reconciliation to restore a freshly created terminal tab
 * (after a stale cached terminal list prunes it on mount, or while a brand-new workspace hydrates).
 */
export const TERMINAL_FOCUS_TIMEOUT_MS = 8_000;

export type WorkspaceLayoutLookup = (workspaceId: string) => PluginWorkspaceLayout;

let workspaceLayoutLookup: WorkspaceLayoutLookup | null = null;
let activeCancel: (() => void) | null = null;

function findTerminalTab(state: PluginWorkspaceLayoutState, terminalId: string) {
  return (
    state.tabs.find(
      (tab) => tab.panelId === TERMINAL_PANEL_ID && tab.params.terminalId === terminalId,
    ) ?? null
  );
}

/** Cancels any pending terminal focus watcher (e.g. when the user opens a different chat or terminal). */
export function cancelPendingTerminalFocus(): void {
  activeCancel?.();
}

/**
 * Registers the host's `client.workspaceLayout` lookup for this plugin installation.
 * Returns a cleanup function that cancels any active watcher and unregisters the lookup.
 */
export function registerWorkspaceLayout(lookup: WorkspaceLayoutLookup): () => void {
  workspaceLayoutLookup = lookup;
  return () => {
    cancelPendingTerminalFocus();
    if (workspaceLayoutLookup === lookup) workspaceLayoutLookup = null;
  };
}

function startTerminalFocus(
  lookup: WorkspaceLayoutLookup,
  workspaceId: string,
  terminalId: string,
  timeoutMs = TERMINAL_FOCUS_TIMEOUT_MS,
): void {
  let layout: PluginWorkspaceLayout;
  try {
    layout = lookup(workspaceId);
  } catch {
    return;
  }

  type Phase = "waiting_for_workspace" | "opened" | "pruned_waiting_reappear";
  let phase: Phase;

  try {
    layout.open({ panelId: TERMINAL_PANEL_ID, params: { terminalId } });
    phase = "opened";
  } catch {
    // Transient when `paseo.workspaces.open(cwd)` created a workspace that hasn't arrived in the client store yet
    // (`PluginWorkspaceUnavailableError`) or before the layout store finishes hydrating.
    phase = "waiting_for_workspace";
  }

  let done = false;
  let handling = false;
  let canTryOpen = phase === "waiting_for_workspace";
  let unsubscribe: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const stop = () => {
    if (done) return;
    done = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    const unsub = unsubscribe;
    unsubscribe = null;
    try {
      unsub?.();
    } catch {
      // Ignore teardown errors from host subscriptions.
    }
    if (activeCancel === stop) activeCancel = null;
  };

  activeCancel = stop;

  const onLayoutChange = () => {
    if (done || handling) return;
    handling = true;
    try {
      const state = layout.get();
      const tab = findTerminalTab(state, terminalId);

      if (phase === "waiting_for_workspace") {
        if (tab) {
          if (state.focusedTabId !== tab.id) {
            try {
              layout.focus(tab.id);
            } catch {
              // Ignore if the workspace disappeared mid-transition.
            }
          }
          stop();
          return;
        }
        if (canTryOpen && (state.panes.length > 0 || state.tabs.length > 0)) {
          canTryOpen = false;
          try {
            layout.open({ panelId: TERMINAL_PANEL_ID, params: { terminalId } });
            phase = "opened";
          } catch {
            // Keep waiting for workspace reconciliation to surface the terminal tab until timeout.
          }
        }
        return;
      }

      if (phase === "opened") {
        if (!tab) {
          // Paseo's workspace reconciliation prunes unknown terminal tabs when a previously visited workspace
          // still holds a stale cached terminal list, then re-inserts the new terminal in the background once
          // `terminals_changed` arrives. Wait for that re-insertion so we can focus it without looping.
          phase = "pruned_waiting_reappear";
          return;
        }
        if (state.focusedTabId !== tab.id) {
          // The tab is still open, so focus moved explicitly (user or another action); never steal it back.
          stop();
        }
        return;
      }

      // phase === "pruned_waiting_reappear"
      if (tab) {
        if (state.focusedTabId !== tab.id) {
          try {
            layout.focus(tab.id);
          } catch {
            // Ignore if the workspace disappeared mid-transition.
          }
        }
        stop();
      }
    } finally {
      handling = false;
    }
  };

  try {
    unsubscribe = layout.subscribe(onLayoutChange);
  } catch {
    stop();
    return;
  }

  timer = setTimeout(stop, timeoutMs);
}

/**
 * Opens and focuses a Paseo terminal tab (`paseo/terminal`) in an already-open workspace without requiring screen
 * navigation. Returns `true` when `workspaceLayout` is registered and `terminalId` is non-empty; `false` otherwise.
 */
export function focusWorkspaceTerminal(
  workspaceId: string,
  terminalId?: string | null,
  options?: { readonly timeoutMs?: number },
): boolean {
  cancelPendingTerminalFocus();
  const trimmedTerminalId = typeof terminalId === "string" ? terminalId.trim() : "";
  if (!trimmedTerminalId || !workspaceLayoutLookup) return false;
  startTerminalFocus(workspaceLayoutLookup, workspaceId, trimmedTerminalId, options?.timeoutMs);
  return true;
}

/**
 * Opens and focuses a Paseo terminal tab (`paseo/terminal`) in `workspaceId` before navigating to the workspace.
 * Falls back cleanly to `navigation.openWorkspace({ workspaceId })` on hosts without `workspaceLayout` or when
 * `terminalId` is absent.
 */
export function openWorkspaceTerminal(
  navigation: Navigation,
  workspaceId: string,
  terminalId?: string | null,
  options?: { readonly timeoutMs?: number },
): void {
  cancelPendingTerminalFocus();
  if (!navigation) return;
  focusWorkspaceTerminal(workspaceId, terminalId, options);
  navigation.openWorkspace({ workspaceId });
}
