import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MuxHooksInput, MuxHooksOutput } from "../shared/rpc.js";
import { DEFAULT_HOOK_APPROVAL_WAIT_SECONDS } from "../shared/settings.js";
import { act, collectText, renderTree, type MountedTree } from "./support/react-test-harness.js";

const mockRpcCalls: Array<{ name: string; input: unknown }> = [];
let mockHooksStatusResponse: MuxHooksOutput;
let mockHooksStatusError: unknown = null;
let mockHooksMutationResult: MuxHooksOutput | null = null;
let mockHooksMutationError: unknown = null;
let mockHooksMutationPending = false;
const mockMutateSpy = vi.fn();
const mockSetQueryData = vi.fn();
const mockInvalidateQueries = vi.fn(async () => {});
const mockToast = { show: vi.fn(), error: vi.fn() };
let lastMutationConfig: {
  mutationFn?: (input: unknown) => Promise<unknown>;
  onSuccess?: (data: MuxHooksOutput, variables: unknown) => void;
  onError?: (error: unknown) => void;
} | null = null;

let mockOverviewData: Record<string, unknown>;
let mockSettingsState: Record<string, unknown>;

vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
  Platform: { OS: "web", select: <T,>(spec: { web?: T; default?: T }) => spec.web ?? spec.default },
  Pressable: "Pressable",
  RefreshControl: "RefreshControl",
  ScrollView: "ScrollView",
  Text: "Text",
  View: "View",
}));

function MockFlatList(props: {
  data?: readonly unknown[];
  renderItem: (info: { item: unknown; index: number }) => React.ReactNode;
  keyExtractor?: (item: unknown, index: number) => string;
  ListHeaderComponent?: React.ReactNode;
  ListEmptyComponent?: React.ReactNode;
}) {
  const items = props.data ?? [];
  return React.createElement(
    "FlatList",
    props,
    props.ListHeaderComponent ?? null,
    items.length === 0
      ? (props.ListEmptyComponent ?? null)
      : items.map((item, index) => {
          const key = props.keyExtractor ? props.keyExtractor(item, index) : String(index);
          return React.createElement(React.Fragment, { key }, props.renderItem({ item, index }));
        }),
  );
}

function MockModal(props: { title?: string; open?: boolean; onOpenChange?: (next: boolean) => void; children?: React.ReactNode }) {
  return React.createElement("Modal", props, props.open ? props.children : null);
}
MockModal.Content = function MockModalContent(props: { children?: React.ReactNode }) {
  return React.createElement("ModalContent", props, props.children);
};

const rpcFnCache = new Map<string, (input: unknown) => Promise<unknown>>();
function stableRpcFn(name: string) {
  let fn = rpcFnCache.get(name);
  if (!fn) {
    fn = async (input: unknown) => {
      mockRpcCalls.push({ name, input });
      if (name === "mux.hooks") {
        const req = input as MuxHooksInput;
        if (req.action === "status") {
          if (mockHooksStatusError) throw mockHooksStatusError;
          return mockHooksStatusResponse;
        }
        if (mockHooksMutationError) throw mockHooksMutationError;
        return mockHooksMutationResult ?? mockHooksStatusResponse;
      }
      if (name === "mux.rex.status") {
        return { resolvedPath: null, version: null };
      }
      return mockOverviewData;
    };
    rpcFnCache.set(name, fn);
  }
  return fn;
}

vi.mock("@getpaseo/plugin/client", () => ({
  usePaseo: () => ({ workspaces: { open: vi.fn() } }),
  useRpc: (contract: { name: string }) => stableRpcFn(contract.name),
  useSettings: () => mockSettingsState,
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  copyText: vi.fn(async () => {}),
  FlatList: MockFlatList,
  Icon: "Icon",
  Loading: "Loading",
  Modal: MockModal,
  ProviderIcon: undefined,
  ScrollView: "ScrollView",
  SettingsAction: "SettingsAction",
  SettingsCard: "SettingsCard",
  SettingsInput: "SettingsInput",
  SettingsRow: "SettingsRow",
  SettingsSection: "SettingsSection",
  SettingsSelect: "SettingsSelect",
  SettingsSwitch: "SettingsSwitch",
  Shortcut: "Shortcut",
  TextInput: "TextInput",
  useToast: () => mockToast,
}));

vi.mock("@tanstack/react-query", () => ({
  useIsMutating: () => 0,
  useQuery: (opts: { queryKey?: readonly unknown[]; enabled?: boolean; select?: (d: unknown) => unknown }) => {
    const key = opts.queryKey ?? [];
    if (key[0] === "mux" && key[1] === "session-hooks") {
      if (opts.enabled === false) return { data: undefined, error: null, dataUpdatedAt: 0, refetch: vi.fn() };
      return {
        data: mockHooksStatusError ? undefined : mockHooksStatusResponse,
        error: mockHooksStatusError,
        dataUpdatedAt: 1,
        refetch: vi.fn(),
      };
    }
    if (key[0] === "mux" && key[1] === "pi-companion") {
      return { data: { state: "current", path: "~/.pi/agent/extensions/paseo-mux-pi-input.ts" }, error: null, dataUpdatedAt: 1, refetch: vi.fn() };
    }
    const selected = typeof opts.select === "function" ? opts.select(mockOverviewData) : mockOverviewData;
    return { data: selected, error: null, dataUpdatedAt: 1, refetch: vi.fn() };
  },
  useMutation: (opts: {
    mutationFn?: (input: unknown) => Promise<unknown>;
    onSuccess?: (data: MuxHooksOutput, variables: unknown) => void;
    onError?: (error: unknown) => void;
  }) => {
    lastMutationConfig = opts;
    return {
      isPending: mockHooksMutationPending,
      error: mockHooksMutationError,
      mutate: (variables: unknown, callbacks?: { onSuccess?: (data: unknown) => void; onError?: (err: unknown) => void }) => {
        mockMutateSpy(variables);
        void Promise.resolve(opts.mutationFn?.(variables)).then(
          (result) => {
            opts.onSuccess?.(result as MuxHooksOutput, variables);
            callbacks?.onSuccess?.(result);
          },
          (err) => {
            opts.onError?.(err);
            callbacks?.onError?.(err);
          },
        );
      },
    };
  },
  useQueryClient: () => ({
    setQueryData: mockSetQueryData,
    invalidateQueries: mockInvalidateQueries,
    getQueryCache: () => ({ find: () => undefined }),
  }),
}));

const THEME = {
  colors: {
    surface0: "#181B1A",
    surface1: "#1E2120",
    surface2: "#272A29",
    border: "#252B2A",
    foreground: "#fafafa",
    foregroundMuted: "#A1A5A4",
    accent: "#20744A",
    accentForeground: "#ffffff",
    statusSuccess: "#6cb17b",
    statusWarning: "#c09664",
    statusDanger: "#d8847b",
  },
};

function makeFourStateHooksStatus(): MuxHooksOutput {
  return {
    ok: true,
    action: "status",
    summary: "Session hooks: 1/4 installed, 1 outdated, 1 unsupported.",
    agents: [
      {
        id: "claude",
        targetId: "claude",
        label: "Claude Code",
        state: "outdated",
        profileDir: "/home/u/.claude",
        profileDirDisplay: "~/.claude",
        profileDirExists: true,
        cliVersion: "2.1.332",
        minVersion: "2.1.75",
        unsupportedReason: null,
        foreignConflict: false,
        foreignFiles: [],
        installFiles: [
          { path: "/home/u/.claude/hooks/paseo-mux-session-hook.sh", displayPath: "~/.claude/hooks/paseo-mux-session-hook.sh", action: "update", target: "claude" },
          { path: "/home/u/.claude/settings.json", displayPath: "~/.claude/settings.json", action: "modify", target: "claude" },
        ],
        removeFiles: [
          { path: "/home/u/.claude/settings.json", displayPath: "~/.claude/settings.json", action: "modify", target: "claude" },
          { path: "/home/u/.claude/hooks/paseo-mux-session-hook.sh", displayPath: "~/.claude/hooks/paseo-mux-session-hook.sh", action: "remove", target: "claude" },
        ],
        skippedEvents: [{ eventKey: "Interrupt", minVersion: "2.1.335" }],
        detail: "Custom statusLine in settings.json will be preserved.",
      },
      {
        id: "codex",
        targetId: "codex",
        label: "Codex",
        state: "installed",
        profileDir: "/home/u/.codex",
        profileDirDisplay: "~/.codex",
        profileDirExists: true,
        cliVersion: "0.172.0",
        minVersion: null,
        unsupportedReason: null,
        foreignConflict: false,
        foreignFiles: [],
        installFiles: [],
        removeFiles: [
          { path: "/home/u/.codex/hooks.json", displayPath: "~/.codex/hooks.json", action: "remove", target: "codex" },
          { path: "/home/u/.codex/hooks/paseo-mux-session-hook.sh", displayPath: "~/.codex/hooks/paseo-mux-session-hook.sh", action: "remove", target: "codex" },
        ],
        skippedEvents: [],
        detail: null,
      },
      {
        id: "agy",
        targetId: "agy",
        label: "Antigravity (agy)",
        state: "unsupported",
        profileDir: "/home/u/.gemini/config",
        profileDirDisplay: "~/.gemini/config",
        profileDirExists: true,
        cliVersion: "1.4.0",
        minVersion: "1.5.25",
        unsupportedReason: "Antigravity CLI 1.4.0 is older than 1.5.25 (hooks unsupported).",
        foreignConflict: false,
        foreignFiles: [],
        installFiles: [],
        removeFiles: [],
        skippedEvents: [],
        detail: "Antigravity CLI 1.4.0 is older than 1.5.25 (hooks unsupported).",
      },
      {
        id: "pi",
        targetId: "pi",
        label: "Pi",
        state: "not_installed",
        profileDir: "/home/u/.pi/agent",
        profileDirDisplay: "~/.pi/agent",
        profileDirExists: true,
        cliVersion: "1.8.0",
        minVersion: null,
        unsupportedReason: null,
        foreignConflict: true,
        foreignFiles: ["~/.pi/agent/extensions/paseo-mux-tmux-hook.ts"],
        installFiles: [],
        removeFiles: [],
        skippedEvents: [],
        detail: "Foreign file or symlink occupies hook script path; it will not be overwritten.",
      },
    ],
    installFiles: [
      { path: "/home/u/.claude/hooks/paseo-mux-session-hook.sh", displayPath: "~/.claude/hooks/paseo-mux-session-hook.sh", action: "update", target: "claude" },
      { path: "/home/u/.claude/settings.json", displayPath: "~/.claude/settings.json", action: "modify", target: "claude" },
    ],
    removeFiles: [
      { path: "/home/u/.claude/settings.json", displayPath: "~/.claude/settings.json", action: "modify", target: "claude" },
      { path: "/home/u/.claude/hooks/paseo-mux-session-hook.sh", displayPath: "~/.claude/hooks/paseo-mux-session-hook.sh", action: "remove", target: "claude" },
      { path: "/home/u/.codex/hooks.json", displayPath: "~/.codex/hooks.json", action: "remove", target: "codex" },
      { path: "/home/u/.codex/hooks/paseo-mux-session-hook.sh", displayPath: "~/.codex/hooks/paseo-mux-session-hook.sh", action: "remove", target: "codex" },
    ],
    results: [],
    notices: ["Claude Code (2.1.332): skipped unsupported hook events: Interrupt (>=2.1.335)"],
  };
}

function findButtonByLabel(tree: MountedTree, label: string) {
  return tree.root.findAll(
    (node) =>
      (node.type as unknown) === "Pressable" &&
      node.props?.accessibilityRole === "button" &&
      (node.props?.accessibilityLabel === label || collectText(node).join("").trim() === label),
  );
}

let mounted: MountedTree | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  mockRpcCalls.length = 0;
  mockHooksStatusResponse = makeFourStateHooksStatus();
  mockHooksStatusError = null;
  mockHooksMutationResult = null;
  mockHooksMutationError = null;
  mockHooksMutationPending = false;
  lastMutationConfig = null;
  mockOverviewData = {
    piEnabled: true,
    connection: { status: "connected", version: "tmux 3.4" },
    backends: {
      mode: "tmux",
      tmux: { enabled: true, available: true, version: "3.4", sessions: 0, error: null },
    },
    workspaces: [],
    chatError: null,
  };
  mockSettingsState = {
    status: "ready",
    revision: 1,
    saving: false,
    saveError: null,
    values: {
      backendMode: "auto",
      defaultLaunchBackend: "auto",
      herdrCoreSocketPath: "",
      rexBin: "",
      enableClaude: true,
      enableCodex: true,
      enableAgy: true,
      enablePi: true,
      compactTimeline: true,
      notificationsEnabled: true,
      hookApprovalWaitSeconds: DEFAULT_HOOK_APPROVAL_WAIT_SECONDS,
      remoteHostAliases: {},
    },
    save: vi.fn(async () => true),
    reload: vi.fn(),
    reset: vi.fn(),
  };
});

afterEach(() => {
  mounted?.unmount();
  mounted = null;
});

import { SessionHooksPanel } from "../client/ui/session-hooks-panel.js";
import { useStyles } from "../client/ui/styles.js";
import { MuxSettings } from "../client/settings.js";
import { MuxOverviewScreen } from "../client/overview.js";

function SessionHooksPanelHarness() {
  const styles = useStyles(THEME as never, false);
  return <SessionHooksPanel theme={THEME as never} styles={styles} />;
}

describe("SessionHooksPanel", () => {
  it("renders all 4 agent states with exact badges, unsupported reason, skipped events, and foreign file warning", () => {
    mounted = renderTree(<SessionHooksPanelHarness />);
    const fullText = collectText(mounted.root).join("\n");

    expect(fullText).toContain("Claude Code");
    expect(fullText).toContain("Outdated");
    expect(fullText).toContain("2.1.332");
    expect(fullText).toContain("Custom statusLine in settings.json will be preserved.");
    expect(fullText).toContain("Skipped events: Interrupt (>=2.1.335)");

    expect(fullText).toContain("Codex");
    expect(fullText).toContain("Installed");

    expect(fullText).toContain("Antigravity (agy)");
    expect(fullText).toContain("Unsupported");
    expect(fullText).toContain("Antigravity CLI 1.4.0 is older than 1.5.25 (hooks unsupported).");

    expect(fullText).toContain("Pi");
    expect(fullText).toContain("Not installed");
    expect(fullText).toContain("Foreign files preserved (will not be overwritten): ~/.pi/agent/extensions/paseo-mux-tmux-hook.ts");

    expect(fullText).toContain("/hooks");
    expect(mockRpcCalls).toEqual([]);
  });

  it("enforces two-step install confirmation listing every file before invoking mux.hooks install", async () => {
    mounted = renderTree(<SessionHooksPanelHarness />);

    const installBtns = findButtonByLabel(mounted, "Install hooks");
    expect(installBtns).toHaveLength(1);

    // Step 1: pressing Install hooks opens confirmation banner with all files and makes ZERO mutating RPC calls.
    act(() => {
      (installBtns[0]!.props.onPress as () => void)();
    });

    expect(mockMutateSpy).not.toHaveBeenCalled();
    expect(mockRpcCalls).toEqual([]);

    const confirmText = collectText(mounted.root).join("\n");
    expect(confirmText).toContain("Confirm hook installation");
    expect(confirmText).toContain("update: ~/.claude/hooks/paseo-mux-session-hook.sh");
    expect(confirmText).toContain("modify: ~/.claude/settings.json");

    // Pressing Cancel aborts with zero writes.
    const cancelBtns = findButtonByLabel(mounted, "Cancel");
    expect(cancelBtns).toHaveLength(1);
    act(() => {
      (cancelBtns[0]!.props.onPress as () => void)();
    });
    expect(mockMutateSpy).not.toHaveBeenCalled();
    expect(collectText(mounted.root).join("\n")).not.toContain("Confirm hook installation");

    // Open again and press Confirm install -> dispatches { action: "install" }.
    act(() => {
      (findButtonByLabel(mounted!, "Install hooks")[0]!.props.onPress as () => void)();
    });
    const confirmInstallBtn = findButtonByLabel(mounted, "Confirm install")[0];
    expect(confirmInstallBtn).toBeDefined();

    mockHooksMutationResult = {
      ...mockHooksStatusResponse,
      action: "install",
      summary: "Hook install: 1 installed.",
      results: [{ id: "claude", targetId: "claude", outcome: "installed", message: "Updated 2 files.", filesChanged: ["~/.claude/settings.json"] }],
      notices: [],
    };
    await act(async () => {
      (confirmInstallBtn!.props.onPress as () => void)();
      await Promise.resolve();
    });

    expect(mockMutateSpy).toHaveBeenCalledExactlyOnceWith({ action: "install" });
    expect(mockRpcCalls).toEqual([{ name: "mux.hooks", input: { action: "install" } }]);
    expect(mockSetQueryData).toHaveBeenCalledWith(["mux", "session-hooks"], mockHooksMutationResult);
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ["mux", "session-hooks"] });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ["mux", "overview"] });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ["mux", "diagnostics"] });
    expect(mockToast.show).toHaveBeenCalledWith("Hook install: 1 installed.", { variant: "success" });
  });

  it("enforces two-step remove confirmation listing every file before invoking mux.hooks remove", async () => {
    mounted = renderTree(<SessionHooksPanelHarness />);

    const removeBtns = findButtonByLabel(mounted, "Remove hooks");
    expect(removeBtns).toHaveLength(1);

    // Step 1: pressing Remove hooks shows danger confirmation with every file and triggers ZERO RPCs.
    act(() => {
      (removeBtns[0]!.props.onPress as () => void)();
    });
    expect(mockMutateSpy).not.toHaveBeenCalled();
    expect(mockRpcCalls).toEqual([]);

    const confirmText = collectText(mounted.root).join("\n");
    expect(confirmText).toContain("Confirm hook removal");
    expect(confirmText).toContain("modify: ~/.claude/settings.json");
    expect(confirmText).toContain("remove: ~/.claude/hooks/paseo-mux-session-hook.sh");
    expect(confirmText).toContain("remove: ~/.codex/hooks.json");
    expect(confirmText).toContain("remove: ~/.codex/hooks/paseo-mux-session-hook.sh");

    const confirmRemoveBtn = findButtonByLabel(mounted, "Confirm remove")[0];
    expect(confirmRemoveBtn).toBeDefined();

    mockHooksMutationResult = {
      ...mockHooksStatusResponse,
      action: "remove",
      summary: "Hook removal: 2 removed.",
      results: [{ id: "claude", targetId: "claude", outcome: "removed", message: "Removed.", filesChanged: [] }],
      notices: [],
    };
    await act(async () => {
      (confirmRemoveBtn!.props.onPress as () => void)();
      await Promise.resolve();
    });

    expect(mockMutateSpy).toHaveBeenCalledExactlyOnceWith({ action: "remove" });
    expect(mockRpcCalls).toEqual([{ name: "mux.hooks", input: { action: "remove" } }]);
    expect(mockToast.show).toHaveBeenCalledWith("Hook removal: 2 removed.", { variant: "success" });
  });

  it("renders alert text when hook action fails and handles warning/error toast outcomes", () => {
    mockHooksMutationError = new Error("Permission denied");
    mounted = renderTree(<SessionHooksPanelHarness />);
    const alerts = mounted.root.findAll(
      (node) => (node.type as unknown) === "Text" && node.props?.accessibilityRole === "alert",
    );
    expect(alerts.some((node) => collectText(node).join("").includes("Permission denied"))).toBe(true);
    expect(lastMutationConfig).not.toBeNull();

    // Verify warning toast when skipped/notices exist, and error toast when ok is false.
    lastMutationConfig!.onSuccess?.(
      {
        ...mockHooksStatusResponse,
        ok: true,
        action: "install",
        summary: "Hook install: 1 installed, 1 skipped.",
        results: [{ id: "pi", targetId: "pi", outcome: "skipped", message: "Foreign file", filesChanged: [] }],
        notices: [],
      },
      { action: "install" },
    );
    expect(mockToast.show).toHaveBeenCalledWith("Hook install: 1 installed, 1 skipped.", { variant: "warning" });

    lastMutationConfig!.onSuccess?.(
      {
        ...mockHooksStatusResponse,
        ok: false,
        action: "install",
        summary: "Hook install: 1 failed.",
        results: [{ id: "claude", targetId: "claude", outcome: "error", message: "EACCES", filesChanged: [] }],
        notices: [],
      },
      { action: "install" },
    );
    expect(mockToast.error).toHaveBeenCalledWith("Hook install: 1 failed.");
  });
});

/** Claude (outdated), Codex (not installed), agy (installed, `targetId` differing from `id`), Pi (nothing to do). */
function makePerAgentHooksStatus(): MuxHooksOutput {
  const base = makeFourStateHooksStatus();
  const [claude, codex, agy, pi] = base.agents;
  const codexFile = { path: "/home/u/.codex/hooks.json", displayPath: "~/.codex/hooks.json", action: "create" as const, target: "codex" };
  const agyFile = { path: "/home/u/.gemini/config/hooks.json", displayPath: "~/.gemini/config/hooks.json", action: "remove" as const, target: "agy" };
  const agents = [
    claude!,
    { ...codex!, state: "not_installed" as const, installFiles: [codexFile], removeFiles: [] },
    { ...agy!, targetId: "antigravity-cli", state: "installed" as const, unsupportedReason: null, detail: null, removeFiles: [agyFile] },
    pi!,
  ];
  return {
    ...base,
    agents,
    installFiles: agents.flatMap((agent) => agent.installFiles),
    removeFiles: agents.flatMap((agent) => agent.removeFiles),
  };
}

function press(tree: MountedTree, label: string) {
  const buttons = findButtonByLabel(tree, label);
  expect(buttons, label).toHaveLength(1);
  act(() => {
    (buttons[0]!.props.onPress as () => void)();
  });
}

async function confirmAndSettle(tree: MountedTree, label: string) {
  await act(async () => {
    (findButtonByLabel(tree, label)[0]!.props.onPress as () => void)();
    await Promise.resolve();
  });
}

function bannerTexts(tree: MountedTree) {
  return tree.root
    .findAll((node) => (node.type as unknown) === "View" && node.props?.accessibilityRole === "alert")
    .map((node) => collectText(node).join("\n"));
}

function rowButtonLabels(tree: MountedTree) {
  return tree.root
    .findAll((node) => (node.type as unknown) === "Pressable" && String(node.props?.accessibilityLabel).includes(" hooks for "))
    .map((node) => `${collectText(node).join("")}: ${node.props.accessibilityLabel as string}`);
}

describe("SessionHooksPanel per-agent actions", () => {
  it("offers each agent only the actions its file lists allow", () => {
    mockHooksStatusResponse = makePerAgentHooksStatus();
    mounted = renderTree(<SessionHooksPanelHarness />);
    expect(rowButtonLabels(mounted)).toEqual([
      "Update: Update hooks for Claude Code",
      "Remove: Remove hooks for Claude Code",
      "Install: Install hooks for Codex",
      "Remove: Remove hooks for Antigravity (agy)",
    ]);

    // An installed agent with pending writes (a custom statusLine still to be chained) can still be updated.
    const [claude, ...rest] = mockHooksStatusResponse.agents;
    mockHooksStatusResponse = { ...mockHooksStatusResponse, agents: [{ ...claude!, state: "installed" }, ...rest] };
    mounted.rerender(<SessionHooksPanelHarness />);
    expect(rowButtonLabels(mounted)).toContain("Update: Update hooks for Claude Code");
  });

  it("installs one agent after listing only its files, and sends nothing on cancel", async () => {
    mockHooksStatusResponse = makePerAgentHooksStatus();
    mounted = renderTree(<SessionHooksPanelHarness />);

    press(mounted, "Install hooks for Codex");
    expect(bannerTexts(mounted)).toHaveLength(1);
    expect(bannerTexts(mounted)[0]).toContain("Confirm hook installation for Codex");
    expect(bannerTexts(mounted)[0]).toContain("create: ~/.codex/hooks.json");
    expect(bannerTexts(mounted)[0]).not.toContain(".claude");

    press(mounted, "Cancel");
    expect(bannerTexts(mounted)).toEqual([]);
    expect(mockMutateSpy).not.toHaveBeenCalled();
    expect(mockRpcCalls).toEqual([]);

    press(mounted, "Install hooks for Codex");
    await confirmAndSettle(mounted, "Confirm install");
    expect(mockRpcCalls).toEqual([{ name: "mux.hooks", input: { action: "install", targets: ["codex"] } }]);
    expect(bannerTexts(mounted)).toEqual([]);
  });

  it("removes one agent by its targetId after listing only its files", async () => {
    mockHooksStatusResponse = makePerAgentHooksStatus();
    mounted = renderTree(<SessionHooksPanelHarness />);

    press(mounted, "Remove hooks for Antigravity (agy)");
    expect(bannerTexts(mounted)[0]).toContain("Confirm hook removal for Antigravity (agy)");
    expect(bannerTexts(mounted)[0]).toContain("remove: ~/.gemini/config/hooks.json");
    expect(bannerTexts(mounted)[0]).not.toContain(".claude");
    expect(mockRpcCalls).toEqual([]);

    await confirmAndSettle(mounted, "Confirm remove");
    expect(mockRpcCalls).toEqual([{ name: "mux.hooks", input: { action: "remove", targets: ["antigravity-cli"] } }]);
  });

  it("keeps one confirmation open, and the panel-wide one still sends no targets", async () => {
    mockHooksStatusResponse = makePerAgentHooksStatus();
    mounted = renderTree(<SessionHooksPanelHarness />);

    press(mounted, "Install hooks for Codex");
    press(mounted, "Remove hooks for Claude Code");
    expect(bannerTexts(mounted)).toHaveLength(1);
    expect(bannerTexts(mounted)[0]).toContain("Confirm hook removal for Claude Code");

    press(mounted, "Install hooks");
    expect(bannerTexts(mounted)).toHaveLength(1);
    expect(bannerTexts(mounted)[0]).not.toContain(" for ");
    expect(bannerTexts(mounted)[0]).toContain("modify: ~/.claude/settings.json");
    expect(bannerTexts(mounted)[0]).toContain("create: ~/.codex/hooks.json");

    await confirmAndSettle(mounted, "Confirm install");
    expect(mockRpcCalls).toEqual([{ name: "mux.hooks", input: { action: "install" } }]);
  });

  it("disables every button while a mutation is pending", () => {
    mockHooksStatusResponse = makePerAgentHooksStatus();
    mounted = renderTree(<SessionHooksPanelHarness />);
    press(mounted, "Install hooks for Codex");

    mockHooksMutationPending = true;
    mounted.rerender(<SessionHooksPanelHarness />);
    const buttons = mounted.root.findAll((node) => (node.type as unknown) === "Pressable");
    expect(buttons).toHaveLength(8);
    expect(buttons.filter((node) => node.props.disabled !== true)).toEqual([]);
  });

  it("closes a single-agent confirmation once that agent has nothing left to change", () => {
    mockHooksStatusResponse = makePerAgentHooksStatus();
    mounted = renderTree(<SessionHooksPanelHarness />);
    press(mounted, "Install hooks for Codex");

    // Claude still has files to install: only the confirmed agent's list decides.
    const before = mockHooksStatusResponse;
    mockHooksStatusResponse = {
      ...before,
      agents: before.agents.map((agent) => (agent.targetId === "codex" ? { ...agent, installFiles: [] } : agent)),
    };
    mounted.rerender(<SessionHooksPanelHarness />);
    expect(bannerTexts(mounted)).toEqual([]);

    mockHooksStatusResponse = before;
    mounted.rerender(<SessionHooksPanelHarness />);
    expect(bannerTexts(mounted)).toEqual([]);
  });
});

describe("Settings & MuxOverviewScreen integration", () => {
  it("includes SessionHooksSection inside MuxSettings", async () => {
    mounted = renderTree(<MuxSettings host={{ id: "local", label: "Local" } as never} theme={THEME as never} layout={{ compact: false } as never} navigation={{} as never} params={{}} />);
    await act(async () => {
      await Promise.resolve();
    });

    const sections = mounted.root.findAll((node) => (node.type as unknown) === "SettingsSection");
    const titles = sections.map((s) => s.props?.title);
    expect(titles).toContain("Session hooks");
    const fullText = collectText(mounted.root).join("\n");
    expect(fullText).toContain("Claude Code");
    expect(fullText).toContain("Install hooks");
    expect(fullText).toContain("Remove hooks");
  });

  it("renders Hooks button, opens HooksSheet, and shows outdated banner only when an agent hook is outdated", () => {
    const props = {
      host: { id: "local", label: "Local" },
      theme: THEME,
      layout: { compact: false },
      navigation: { openAgent: vi.fn(), openWorkspace: vi.fn() },
      params: {},
    };

    // Outdated agent present -> banner shown + Hooks button opens HooksSheet.
    mounted = renderTree(<MuxOverviewScreen {...(props as never)} />);
    const textWithOutdated = collectText(mounted.root).join("\n");
    expect(textWithOutdated).toContain("Session hooks are outdated");
    expect(textWithOutdated).toContain("Claude Code");

    const hooksButtons = findButtonByLabel(mounted, "Hooks");
    expect(hooksButtons).toHaveLength(1);

    const hooksModalBefore = mounted.root.findAll(
      (node) => (node.type as unknown) === "Modal" && node.props?.title === "Session hooks",
    )[0];
    expect(hooksModalBefore?.props?.open).toBe(false);

    // Pressing Review hooks in the outdated banner opens HooksSheet.
    const reviewBtn = findButtonByLabel(mounted, "Review hooks")[0];
    expect(reviewBtn).toBeDefined();
    act(() => {
      (reviewBtn!.props.onPress as () => void)();
    });

    const hooksModalAfterBanner = mounted.root.findAll(
      (node) => (node.type as unknown) === "Modal" && node.props?.title === "Session hooks",
    )[0];
    expect(hooksModalAfterBanner?.props?.open).toBe(true);

    // Close and re-open via the header Hooks button.
    act(() => {
      (hooksModalAfterBanner!.props.onOpenChange as (next: boolean) => void)(false);
    });
    expect(
      mounted.root.findAll((node) => (node.type as unknown) === "Modal" && node.props?.title === "Session hooks")[0]
        ?.props?.open,
    ).toBe(false);

    act(() => {
      (findButtonByLabel(mounted!, "Hooks")[0]!.props.onPress as () => void)();
    });
    expect(
      mounted.root.findAll((node) => (node.type as unknown) === "Modal" && node.props?.title === "Session hooks")[0]
        ?.props?.open,
    ).toBe(true);

    // Fresh sandbox where all hooks are simply not_installed -> NO outdated banner shown.
    mockHooksStatusResponse = {
      ...makeFourStateHooksStatus(),
      agents: makeFourStateHooksStatus().agents.map((a) => ({ ...a, state: "not_installed" })),
    };
    mounted.rerender(<MuxOverviewScreen {...(props as never)} />);
    expect(collectText(mounted.root).join("\n")).not.toContain("Session hooks are outdated");
  });
});
