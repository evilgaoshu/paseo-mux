import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  PluginLayoutTab,
  PluginPanelTarget,
  PluginWorkspaceLayout,
  PluginWorkspaceLayoutEvent,
  PluginWorkspaceLayoutState,
} from "@getpaseo/plugin/client";
import {
  cancelPendingTerminalFocus,
  openWorkspaceTerminal,
  registerWorkspaceLayout,
  TERMINAL_FOCUS_TIMEOUT_MS,
  TERMINAL_PANEL_ID,
} from "../client/terminal-focus.js";

function chatTab(id = "tab-chat-1", agentId = "agent-1"): PluginLayoutTab {
  return {
    id,
    paneId: "main",
    panelId: "paseo/agent",
    params: { agentId },
    locations: ["workspace", "explorer"],
    title: "Chat",
    modified: false,
  };
}

function terminalTab(id: string, terminalId: string): PluginLayoutTab {
  return {
    id,
    paneId: "main",
    panelId: TERMINAL_PANEL_ID,
    params: { terminalId },
    locations: ["workspace", "explorer"],
    title: "Terminal",
    modified: false,
  };
}

function createFakeWorkspaceLayout(
  workspaceId: string,
  initial: {
    available?: boolean;
    tabs?: PluginLayoutTab[];
    focusedTabId?: string | null;
  } = {},
) {
  let available = initial.available ?? true;
  let tabs: PluginLayoutTab[] = [...(initial.tabs ?? [chatTab()])];
  let focusedTabId: string | null = initial.focusedTabId ?? tabs[0]?.id ?? null;
  let seq = 0;
  const listeners = new Set<(event: PluginWorkspaceLayoutEvent) => void>();

  const get = (): PluginWorkspaceLayoutState => {
    if (!available) {
      return {
        panes: [],
        tabs: [],
        focusedPaneId: null,
        focusedTabId: null,
        explorer: { visible: false },
      };
    }
    return {
      panes: [
        {
          id: "main",
          kind: "main",
          tabIds: tabs.map((t) => t.id),
          activeTabId: focusedTabId,
        },
      ],
      tabs: [...tabs],
      focusedPaneId: "main",
      focusedTabId,
      explorer: { visible: false },
    };
  };

  const emit = () => {
    for (const listener of [...listeners]) listener({ type: "changed" });
  };

  const open = vi.fn((target: PluginPanelTarget) => {
    if (!available) {
      const error = new Error("The workspace is not available on this client.");
      error.name = "PluginWorkspaceUnavailableError";
      throw error;
    }
    const existing = tabs.find(
      (t) => t.panelId === target.panelId && t.params.terminalId === target.params?.terminalId,
    );
    if (existing) {
      focusedTabId = existing.id;
      emit();
      return { tabId: existing.id, paneId: "main" };
    }
    const tabId = `tab_open_${++seq}`;
    const next: PluginLayoutTab = {
      id: tabId,
      paneId: "main",
      panelId: target.panelId,
      params: { ...(target.params ?? {}) },
      locations: ["workspace", "explorer"],
      title: "Terminal",
      modified: false,
    };
    tabs = [...tabs, next];
    focusedTabId = tabId;
    emit();
    return { tabId, paneId: "main" };
  });

  const focus = vi.fn((tabId: string) => {
    if (!available) {
      const error = new Error("The workspace is not available on this client.");
      error.name = "PluginWorkspaceUnavailableError";
      throw error;
    }
    if (!tabs.some((t) => t.id === tabId)) return;
    focusedTabId = tabId;
    emit();
  });

  const subscribe = vi.fn((listener: (event: PluginWorkspaceLayoutEvent) => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  });

  const layout: PluginWorkspaceLayout = {
    workspaceId,
    open,
    focus,
    close: vi.fn(),
    move: vi.fn(),
    closePane: vi.fn(),
    explorer: { show: vi.fn(), hide: vi.fn(), toggle: vi.fn() },
    get,
    subscribe,
  };

  return {
    layout,
    open,
    focus,
    subscribe,
    listenerCount: () => listeners.size,
    setAvailable(next: boolean, nextTabs?: PluginLayoutTab[], nextFocused?: string | null) {
      available = next;
      if (nextTabs) tabs = [...nextTabs];
      if (nextFocused !== undefined) focusedTabId = nextFocused;
      emit();
    },
    pruneTerminal(terminalId: string) {
      tabs = tabs.filter((t) => !(t.panelId === TERMINAL_PANEL_ID && t.params.terminalId === terminalId));
      if (!tabs.some((t) => t.id === focusedTabId)) {
        focusedTabId = tabs[0]?.id ?? null;
      }
      emit();
    },
    addTerminalInBackground(tabId: string, terminalId: string) {
      tabs = [...tabs, terminalTab(tabId, terminalId)];
      emit();
    },
    userFocusTab(tabId: string) {
      focusedTabId = tabId;
      emit();
    },
  };
}

describe("openWorkspaceTerminal", () => {
  afterEach(() => {
    cancelPendingTerminalFocus();
    vi.useRealTimers();
  });

  it("opens the paseo/terminal tab before navigating to the workspace", () => {
    const fake = createFakeWorkspaceLayout("ws-1");
    const unregister = registerWorkspaceLayout(() => fake.layout);
    const callOrder: string[] = [];
    fake.open.mockImplementation((target) => {
      callOrder.push(`layout.open:${target.panelId}:${target.params?.terminalId}`);
      return { tabId: "tab-t1", paneId: "main" };
    });
    const navigation = {
      openAgent: vi.fn(),
      openWorkspace: vi.fn(({ workspaceId }: { readonly workspaceId: string }) => {
        callOrder.push(`nav.openWorkspace:${workspaceId}`);
      }),
    };

    try {
      openWorkspaceTerminal(navigation, "ws-1", "term-1");
      expect(callOrder).toEqual([
        "layout.open:paseo/terminal:term-1",
        "nav.openWorkspace:ws-1",
      ]);
      expect(navigation.openWorkspace).toHaveBeenCalledExactlyOnceWith({ workspaceId: "ws-1" });
    } finally {
      unregister();
    }
  });

  it("re-focuses the terminal tab once after stale-cache reconciliation prunes and re-inserts it in the background", () => {
    const fake = createFakeWorkspaceLayout("ws-1");
    const unregister = registerWorkspaceLayout(() => fake.layout);
    const navigation = { openAgent: vi.fn(), openWorkspace: vi.fn() };

    try {
      openWorkspaceTerminal(navigation, "ws-1", "term-42");
      expect(fake.open).toHaveBeenCalledTimes(1);
      expect(fake.layout.get().focusedTabId).toBe("tab_open_1");

      // Simulate WorkspaceScreen mounting with a stale terminals replica cache:
      // Paseo's reconcileWorkspaceTabs prunes the new terminal tab and falls back to the chat tab.
      fake.pruneTerminal("term-42");
      expect(fake.layout.get().focusedTabId).toBe("tab-chat-1");
      // Must NOT immediately call layout.open again while the cache is still stale (would loop).
      expect(fake.open).toHaveBeenCalledTimes(1);
      expect(fake.focus).not.toHaveBeenCalled();

      // Simulate terminals_changed arriving: Paseo inserts the terminal tab in the background (focus: false)
      // under a deterministic tab id.
      fake.addTerminalInBackground("terminal_term-42", "term-42");
      expect(fake.focus).toHaveBeenCalledExactlyOnceWith("terminal_term-42");
      expect(fake.layout.get().focusedTabId).toBe("terminal_term-42");
      // Watcher stops immediately once re-focused, so later user tab switches are never overridden.
      expect(fake.listenerCount()).toBe(0);

      fake.userFocusTab("tab-chat-1");
      expect(fake.focus).toHaveBeenCalledTimes(1);
      expect(fake.layout.get().focusedTabId).toBe("tab-chat-1");
    } finally {
      unregister();
    }
  });

  it("stops watching immediately if the user switches tabs while the terminal tab is still open", () => {
    const fake = createFakeWorkspaceLayout("ws-1");
    const unregister = registerWorkspaceLayout(() => fake.layout);
    const navigation = { openAgent: vi.fn(), openWorkspace: vi.fn() };

    try {
      openWorkspaceTerminal(navigation, "ws-1", "term-7");
      expect(fake.listenerCount()).toBe(1);

      // User switches to the chat tab manually (terminal tab is still present, not pruned).
      fake.userFocusTab("tab-chat-1");
      expect(fake.focus).not.toHaveBeenCalled();
      expect(fake.listenerCount()).toBe(0);
    } finally {
      unregister();
    }
  });

  it("opens and focuses the terminal once a brand-new workspace arrives in the client layout store", () => {
    const fake = createFakeWorkspaceLayout("ws-new", { available: false, tabs: [], focusedTabId: null });
    const unregister = registerWorkspaceLayout(() => fake.layout);
    const navigation = { openAgent: vi.fn(), openWorkspace: vi.fn() };

    try {
      openWorkspaceTerminal(navigation, "ws-new", "term-new");
      expect(fake.open).toHaveBeenCalledTimes(1); // threw PluginWorkspaceUnavailableError
      expect(navigation.openWorkspace).toHaveBeenCalledExactlyOnceWith({ workspaceId: "ws-new" });
      expect(fake.listenerCount()).toBe(1);

      // Workspace arrives with a default tab before terminals list arrives -> watcher opens paseo/terminal.
      fake.setAvailable(true, [chatTab("tab-default")], "tab-default");
      expect(fake.open).toHaveBeenCalledTimes(2);
      expect(fake.layout.get().focusedTabId).toBe("tab_open_1");
    } finally {
      unregister();
    }
  });

  it("focuses the terminal directly when a brand-new workspace arrives with the terminal already reconciled in background", () => {
    const fake = createFakeWorkspaceLayout("ws-new", { available: false, tabs: [], focusedTabId: null });
    const unregister = registerWorkspaceLayout(() => fake.layout);
    const navigation = { openAgent: vi.fn(), openWorkspace: vi.fn() };

    try {
      openWorkspaceTerminal(navigation, "ws-new", "term-new");
      expect(fake.open).toHaveBeenCalledTimes(1);

      // Workspace arrives with both default tab (focused) and reconciled terminal tab (unfocused).
      fake.setAvailable(true, [chatTab("tab-default"), terminalTab("terminal_term-new", "term-new")], "tab-default");
      expect(fake.open).toHaveBeenCalledTimes(1);
      expect(fake.focus).toHaveBeenCalledExactlyOnceWith("terminal_term-new");
      expect(fake.layout.get().focusedTabId).toBe("terminal_term-new");
      expect(fake.listenerCount()).toBe(0);
    } finally {
      unregister();
    }
  });

  it("cleans up the watcher after timeout, on cancelPendingTerminalFocus, and on unregister", () => {
    vi.useFakeTimers();
    const fake = createFakeWorkspaceLayout("ws-1");
    const unregister = registerWorkspaceLayout(() => fake.layout);
    const navigation = { openAgent: vi.fn(), openWorkspace: vi.fn() };

    try {
      openWorkspaceTerminal(navigation, "ws-1", "term-timeout");
      expect(fake.listenerCount()).toBe(1);
      vi.advanceTimersByTime(TERMINAL_FOCUS_TIMEOUT_MS);
      expect(fake.listenerCount()).toBe(0);

      openWorkspaceTerminal(navigation, "ws-1", "term-cancel");
      expect(fake.listenerCount()).toBe(1);
      cancelPendingTerminalFocus();
      expect(fake.listenerCount()).toBe(0);

      openWorkspaceTerminal(navigation, "ws-1", "term-unregister");
      expect(fake.listenerCount()).toBe(1);
      unregister();
      expect(fake.listenerCount()).toBe(0);
    } finally {
      unregister();
    }
  });

  it("falls back cleanly to navigation.openWorkspace when workspaceLayout is unregistered or terminalId is absent", () => {
    const navigation = { openAgent: vi.fn(), openWorkspace: vi.fn() };
    openWorkspaceTerminal(navigation, "ws-legacy", "term-1");
    expect(navigation.openWorkspace).toHaveBeenCalledExactlyOnceWith({ workspaceId: "ws-legacy" });

    const fake = createFakeWorkspaceLayout("ws-2");
    const unregister = registerWorkspaceLayout(() => fake.layout);
    try {
      openWorkspaceTerminal(navigation, "ws-2", null);
      expect(fake.open).not.toHaveBeenCalled();
      expect(navigation.openWorkspace).toHaveBeenLastCalledWith({ workspaceId: "ws-2" });
    } finally {
      unregister();
    }
  });
});
