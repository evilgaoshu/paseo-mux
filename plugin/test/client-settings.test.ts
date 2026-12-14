import { beforeEach, describe, expect, it, vi } from "vitest";
import { settingsRpc } from "@getpaseo/plugin";
import {
  DEFAULT_HOOK_APPROVAL_WAIT_SECONDS,
  isValidHookApprovalWaitSeconds,
  MAX_HOOK_APPROVAL_WAIT_SECONDS,
  MIN_HOOK_APPROVAL_WAIT_SECONDS,
  muxSettings,
} from "../shared/settings.js";
import { reconcilePathsDraft } from "../client/settings-paths-draft.js";
import { contrastRatio, derivePalette, type ThemeColors } from "../client/ui/theme-colors.js";

type EffectEntry = { deps: readonly unknown[] | undefined; effect: () => void };

let stateSlots: unknown[] = [];
let stateCursor = 0;
let effectSlots: EffectEntry[] = [];
let effectCursor = 0;
let pendingEffects: number[] = [];

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

function resetHooks(): void {
  stateSlots = [];
  stateCursor = 0;
  effectSlots = [];
  effectCursor = 0;
  pendingEffects = [];
}

let mockSettingsState: Record<string, unknown>;
let mockHosts: readonly { readonly serverId: string; readonly label: string; readonly status: "idle" | "connecting" | "online" | "offline" | "error" }[] | null;
let mockCompanionQuery: { data?: Record<string, unknown>; error?: unknown };
let mockSessionHooksQuery: { data?: Record<string, unknown>; error?: unknown };
let mockSessionHooksAction: { isPending: boolean; error?: unknown; mutate: ReturnType<typeof vi.fn> };
let mockInstallState: { isPending: boolean; error?: unknown; mutate: ReturnType<typeof vi.fn> };
let mockRpcFn: ReturnType<typeof vi.fn<(input: unknown) => Promise<unknown>>>;
let mockRexStatusFn: ReturnType<typeof vi.fn<(input: unknown) => Promise<unknown>>>;
let mockDisableUsageGuardFn: ReturnType<typeof vi.fn<(input: unknown) => Promise<unknown>>>;
let mockCopyText: ReturnType<typeof vi.fn<(text: string) => Promise<void>>>;
let mockInvalidateQueries: ReturnType<typeof vi.fn<(filters?: unknown) => Promise<void>>>;

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useState: <T,>(init: T | (() => T)) => {
      const idx = stateCursor++;
      if (!(idx in stateSlots)) {
        stateSlots[idx] = typeof init === "function" ? (init as () => T)() : init;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        stateSlots[idx] = typeof next === "function" ? (next as (prev: T) => T)(stateSlots[idx] as T) : next;
      };
      return [stateSlots[idx] as T, setState] as const;
    },
    useMemo: <T,>(fn: () => T) => fn(),
    useCallback: <T,>(fn: T) => fn,
    useEffect: (effect: () => void, deps?: readonly unknown[]) => {
      const idx = effectCursor++;
      const prev = effectSlots[idx];
      if (!prev || deps === undefined || depsChanged(prev.deps, deps)) {
        effectSlots[idx] = { deps, effect };
        pendingEffects.push(idx);
      }
    },
  };
});

vi.mock("react-native", () => ({
  Platform: {
    OS: "android",
    select: <T,>(spec: { android?: T; default?: T }) => spec.android ?? spec.default,
  },
  Pressable: "Pressable",
  Text: "Text",
  View: "View",
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (contract?: { name?: string }) =>
    contract?.name === "mux.rex.status"
      ? mockRexStatusFn
      : contract?.name === "mux.usage-guard.disable"
        ? mockDisableUsageGuardFn
        : mockRpcFn,
  useSettings: () => mockSettingsState,
  get useHosts() {
    if (!mockHosts) return undefined;
    return () => mockHosts!;
  },
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  copyText: (text: string) => mockCopyText(text),
  Icon: "Icon",
  Loading: "Loading",
  ProviderIcon: undefined,
  SettingsAction: "SettingsAction",
  SettingsCard: "SettingsCard",
  SettingsInput: "SettingsInput",
  SettingsRow: "SettingsRow",
  SettingsSection: "SettingsSection",
  SettingsSelect: "SettingsSelect",
  SettingsSwitch: "SettingsSwitch",
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: () => mockCompanionQuery,
  useQueryClient: () => ({ invalidateQueries: (filters?: unknown) => mockInvalidateQueries(filters) }),
}));

vi.mock("../client/ui/hooks.js", () => ({
  PI_COMPANION_QUERY_KEY: ["mux", "pi-companion"],
  SESSION_HOOKS_QUERY_KEY: ["mux", "session-hooks"],
  useInstallCompanion: () => mockInstallState,
  useSessionHooksStatus: () => mockSessionHooksQuery,
  useSessionHooksAction: () => mockSessionHooksAction,
}));

interface ElementNode {
  type: unknown;
  key?: string | number | null;
  props?: Record<string, unknown>;
}

/** Recursively expand function components so nested Settings subcomponents are rendered and inspectable. */
function renderTree(node: unknown): unknown {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(renderTree);
  const el = node as ElementNode;
  if (!("type" in el)) return node;
  if (typeof el.type === "function") {
    return renderTree((el.type as (props: Record<string, unknown>) => unknown)(el.props ?? {}));
  }
  if (el.props && "children" in el.props) {
    return { ...el, props: { ...el.props, children: renderTree(el.props.children) } };
  }
  return el;
}

function collectElements(node: unknown, predicate: (el: ElementNode) => boolean, out: ElementNode[] = []): ElementNode[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  const el = node as ElementNode;
  if ("type" in el) {
    if (predicate(el)) out.push(el);
    if (el.props && "children" in el.props) collectElements(el.props.children, predicate, out);
  }
  return out;
}

function textContent(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textContent).join("");
  if (node && typeof node === "object" && "props" in node) {
    return textContent((node as ElementNode).props?.children);
  }
  return "";
}

// Dark theme whose raw statusDanger and statusWarning fail WCAG AA on surface1 unless lifted via paletteFor(theme).
const LOW_CONTRAST_DARK: ThemeColors = {
  surface0: "#181B1A",
  surface1: "#1E2120",
  surface2: "#272A29",
  border: "#252B2A",
  foreground: "#fafafa",
  foregroundMuted: "#A1A5A4",
  accent: "#20744A",
  accentForeground: "#ffffff",
  statusSuccess: "#2d6a3e",
  statusWarning: "#7a5a00",
  statusDanger: "#7a2020",
};

const THEME = { colors: LOW_CONTRAST_DARK };

async function renderSettings(
  layout?: { compact: boolean; platform?: string },
  host?: { id: string; label: string },
) {
  stateCursor = 0;
  effectCursor = 0;
  pendingEffects = [];
  // Computed specifier: keep react-native ambient types out of server tsconfig.json.
  const modPath = "../client/settings.js";
  const { MuxSettings } = (await import(modPath)) as {
    MuxSettings: (props: Record<string, unknown>) => unknown;
  };
  const props: Record<string, unknown> = { theme: THEME };
  if (layout) props.layout = layout;
  if (host) props.host = host;
  const tree = renderTree(MuxSettings(props));
  for (const idx of pendingEffects) effectSlots[idx]!.effect();
  return tree;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetHooks();
  mockHosts = null;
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
      preferHookStatus: false,
      remoteHostAliases: {},
    },
    save: vi.fn(async () => true),
    reload: vi.fn(),
    reset: vi.fn(),
  };
  mockCompanionQuery = { data: { state: "current", path: "/home/u/.pi/agent/extensions/paseo-mux-pi-input.ts" } };
  mockSessionHooksQuery = {
    data: {
      ok: true,
      action: "status",
      summary: "Session hooks: 0/4 installed.",
      agents: [],
      installFiles: [],
      removeFiles: [],
      results: [],
      notices: [],
    },
  };
  mockSessionHooksAction = { isPending: false, error: undefined, mutate: vi.fn() };
  mockInstallState = { isPending: false, error: undefined, mutate: vi.fn() };
  mockRpcFn = vi.fn<(input: unknown) => Promise<unknown>>();
  mockRexStatusFn = vi.fn<(input: unknown) => Promise<unknown>>(async () => ({ resolvedPath: null, version: null }));
  mockDisableUsageGuardFn = vi.fn<(input: unknown) => Promise<unknown>>();
  mockCopyText = vi.fn<(text: string) => Promise<void>>(async () => {});
  mockInvalidateQueries = vi.fn<(filters?: unknown) => Promise<void>>(async () => {});
});

describe("MuxSettings native Loading state (Issue #195)", () => {
  it("renders Paseo's native <Loading /> inside a bounded relative container while settings are loading", async () => {
    mockSettingsState = { status: "loading" };

    const tree = (await renderSettings()) as ElementNode;
    expect(tree.type).toBe("View");
    expect(tree.props).toMatchObject({
      accessibilityLabel: "Loading settings",
      accessibilityState: { busy: true },
      style: expect.objectContaining({ position: "relative", width: "100%" }),
    });
    expect((tree.props?.style as { minHeight?: number })?.minHeight).toBeGreaterThanOrEqual(120);
    const loadingNodes = collectElements(tree, (el) => el.type === "Loading");
    expect(loadingNodes).toHaveLength(1);
    expect(textContent(tree)).not.toContain("Loading settings…");
  });
});

describe("MuxSettings WCAG AA contrast via paletteFor (Issue #21 P3)", () => {
  it("uses paletteFor(theme).statusDanger for settings save errors and Pi companion install errors", async () => {
    const expectedPalette = derivePalette(LOW_CONTRAST_DARK);
    expect(contrastRatio(LOW_CONTRAST_DARK.statusDanger, LOW_CONTRAST_DARK.surface1)!).toBeLessThan(4.5);
    expect(contrastRatio(expectedPalette.statusDanger, LOW_CONTRAST_DARK.surface1)!).toBeGreaterThanOrEqual(4.5);

    mockSettingsState.saveError = "Invalid socket path";
    mockInstallState.error = new Error("Permission denied");

    const tree = await renderSettings();
    const alerts = collectElements(tree, (el) => el.type === "Text" && el.props?.accessibilityRole === "alert");
    const saveAlert = alerts.find((el) => textContent(el) === "Invalid socket path");
    const installAlert = alerts.find((el) => textContent(el) === "Permission denied");

    expect(saveAlert).toBeDefined();
    expect(saveAlert!.props?.style).toEqual({ color: expectedPalette.statusDanger });
    expect(installAlert).toBeDefined();
    expect(installAlert!.props?.style).toEqual({ color: expectedPalette.statusDanger });
  });

  it("uses paletteFor(theme).statusWarning and statusDanger in CopyDiagnostics alerts", async () => {
    const expectedPalette = derivePalette(LOW_CONTRAST_DARK);
    expect(contrastRatio(LOW_CONTRAST_DARK.statusWarning, LOW_CONTRAST_DARK.surface1)!).toBeLessThan(4.5);
    expect(contrastRatio(expectedPalette.statusWarning, LOW_CONTRAST_DARK.surface1)!).toBeGreaterThanOrEqual(4.5);

    // 1) Successful fetch with unsafe usageGuard -> warning alert uses lifted statusWarning,
    //    followed by clipboard failure -> danger alert uses lifted statusDanger.
    mockRpcFn.mockResolvedValueOnce({
      pluginVersion: "0.4.0",
      backend: { status: "connected", version: "0.1.0", autoStarted: false },
      companion: { state: "current", path: "/home/u/.pi/agent/extensions/paseo-mux-pi-input.ts" },
      paseoUsageGuard: { safe: false, configPath: "/home/u/.paseo/config.json", warning: "Disable usage polling" },
      panes: [],
    });
    mockCopyText.mockRejectedValueOnce(new Error("clipboard unavailable"));

    const initialTree = await renderSettings();
    const copyAction = collectElements(initialTree, (el) => el.type === "SettingsAction" && el.props?.label === "Bug report info")[0];
    expect(copyAction).toBeDefined();
    await (copyAction!.props!.onPress as () => Promise<void>)();

    const afterCopyTree = await renderSettings();
    const alerts = collectElements(afterCopyTree, (el) => el.type === "Text" && el.props?.accessibilityRole === "alert");
    const warningAlert = alerts.find((el) => textContent(el).includes("Disable usage polling"));
    const dangerAlert = alerts.find((el) => textContent(el).includes("Couldn't copy"));

    expect(warningAlert).toBeDefined();
    expect(warningAlert!.props?.style).toEqual({ color: expectedPalette.statusWarning });
    expect(dangerAlert).toBeDefined();
    expect(dangerAlert!.props?.style).toEqual({ color: expectedPalette.statusDanger });
  });
});

describe("MuxSettings Pi companion replace confirmation and destructive styling", () => {
  it("renders foreign companion Replace with destructive styling inside SettingsRow and requires inline confirmation", async () => {
    const path = "/home/u/.pi/agent/extensions/paseo-mux-pi-input.ts";
    mockCompanionQuery = { data: { state: "foreign", path } };

    const initialTree = await renderSettings();
    // Should not use SettingsAction (which lacks destructive styling); uses SettingsRow + destructive Button.
    expect(collectElements(initialTree, (el) => el.type === "SettingsAction" && el.props?.label === "Another file is in its place")).toEqual([]);
    const foreignRow = collectElements(initialTree, (el) => el.type === "SettingsRow" && el.props?.label === "Another file is in its place")[0];
    expect(foreignRow).toBeDefined();

    const triggerBtn = collectElements(foreignRow, (el) => el.type === "Pressable" && el.props?.accessibilityRole === "button")[0];
    expect(triggerBtn).toBeDefined();
    expect(textContent(triggerBtn)).toBe("Replace");
    const triggerStyles = (triggerBtn!.props!.style as (state: { pressed: boolean }) => unknown[])({ pressed: false });
    expect(triggerStyles[0]).toMatchObject({
      backgroundColor: LOW_CONTRAST_DARK.statusDanger,
      borderColor: LOW_CONTRAST_DARK.statusDanger,
    });

    // First tap does not mutate; reveals inline danger confirmation Banner with Replace and Cancel buttons.
    (triggerBtn!.props!.onPress as () => void)();
    expect(mockInstallState.mutate).not.toHaveBeenCalled();

    const confirmTree = await renderSettings();
    const rowWhileConfirming = collectElements(confirmTree, (el) => el.type === "SettingsRow" && el.props?.label === "Another file is in its place")[0];
    expect(collectElements(rowWhileConfirming, (el) => el.type === "Pressable")).toEqual([]);

    const dangerBanner = collectElements(confirmTree, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")[0];
    expect(dangerBanner).toBeDefined();
    expect(textContent(dangerBanner)).toContain("Replace existing file?");
    expect(textContent(dangerBanner)).toContain(path);
    const confirmButtons = collectElements(dangerBanner, (el) => el.type === "Pressable" && el.props?.accessibilityRole === "button");
    const confirmReplaceBtn = confirmButtons.find((el) => textContent(el) === "Replace");
    const cancelBtn = confirmButtons.find((el) => textContent(el) === "Cancel");
    expect(confirmReplaceBtn).toBeDefined();
    expect(cancelBtn).toBeDefined();
    const confirmReplaceStyles = (confirmReplaceBtn!.props!.style as (state: { pressed: boolean }) => unknown[])({ pressed: false });
    expect(confirmReplaceStyles[0]).toMatchObject({
      backgroundColor: LOW_CONTRAST_DARK.statusDanger,
      borderColor: LOW_CONTRAST_DARK.statusDanger,
    });

    // Cancel closes the confirmation without mutating and restores the row button.
    (cancelBtn!.props!.onPress as () => void)();
    const afterCancelTree = await renderSettings();
    expect(collectElements(afterCancelTree, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")).toEqual([]);
    expect(mockInstallState.mutate).not.toHaveBeenCalled();

    // Open confirm again -> pending shows "Replacing…" and disables button; non-pending confirm mutates.
    const restoredTrigger = collectElements(
      collectElements(afterCancelTree, (el) => el.type === "SettingsRow" && el.props?.label === "Another file is in its place")[0],
      (el) => el.type === "Pressable",
    )[0];
    (restoredTrigger!.props!.onPress as () => void)();

    mockInstallState.isPending = true;
    const pendingTree = await renderSettings({ compact: true });
    const pendingBanner = collectElements(pendingTree, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")[0];
    const pendingButtons = collectElements(pendingBanner, (el) => el.type === "Pressable" && el.props?.accessibilityRole === "button");
    const replacingBtn = pendingButtons.find((el) => textContent(el) === "Replacing…");
    expect(replacingBtn?.props?.disabled).toBe(true);
    (replacingBtn!.props!.onPress as () => void)();
    expect(mockInstallState.mutate).not.toHaveBeenCalled();

    mockInstallState.isPending = false;
    const readyTree = await renderSettings({ compact: true });
    const readyButtons = collectElements(
      collectElements(readyTree, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")[0],
      (el) => el.type === "Pressable" && el.props?.accessibilityRole === "button",
    );
    (readyButtons.find((el) => textContent(el) === "Replace")!.props!.onPress as () => void)();
    expect(mockInstallState.mutate).toHaveBeenCalledOnce();
    expect(mockInstallState.mutate).toHaveBeenCalledWith("replace", expect.objectContaining({ onSuccess: expect.any(Function) }));

    // Completing replace resets confirm state.
    const opts = mockInstallState.mutate.mock.calls[0]![1] as { onSuccess?: () => void };
    opts.onSuccess?.();
    const afterSuccessTree = await renderSettings();
    expect(collectElements(afterSuccessTree, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")).toEqual([]);

    // Leaving "foreign" state also resets confirm state.
    const triggerAgain = collectElements(
      collectElements(afterSuccessTree, (el) => el.type === "SettingsRow" && el.props?.label === "Another file is in its place")[0],
      (el) => el.type === "Pressable",
    )[0];
    (triggerAgain!.props!.onPress as () => void)();
    mockCompanionQuery = { data: { state: "current", path } };
    await renderSettings();
    mockCompanionQuery = { data: { state: "foreign", path } };
    const returnedForeignTree = await renderSettings();
    expect(collectElements(returnedForeignTree, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")).toEqual([]);
  });

  it("keeps Install (missing) and Update (outdated) one-tap via SettingsAction", async () => {
    const path = "/home/u/.pi/agent/extensions/paseo-mux-pi-input.ts";
    for (const [state, label, actionLabel] of [
      ["missing", "Not installed", "Install"],
      ["outdated", "Outdated", "Update"],
    ] as const) {
      mockInstallState.mutate.mockClear();
      mockCompanionQuery = { data: { state, path } };
      const tree = await renderSettings();
      const action = collectElements(tree, (el) => el.type === "SettingsAction" && el.props?.label === label)[0];
      expect(action?.props?.actionLabel).toBe(actionLabel);
      (action!.props!.onPress as () => void)();
      expect(mockInstallState.mutate).toHaveBeenCalledOnce();
      expect(mockInstallState.mutate).toHaveBeenCalledWith("install");
      expect(collectElements(tree, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")).toEqual([]);
    }
  });
});

describe("MuxSettings defaultLaunchBackend (Issue #163)", () => {
  it("shows Default launch backend selector when backendMode is auto, saves changes, and invalidates queries", async () => {
    const save = mockSettingsState.save as ReturnType<typeof vi.fn>;
    const tree = await renderSettings();
    const select = collectElements(tree, (el) => el.type === "SettingsSelect" && el.props?.label === "Default launch backend")[0];
    expect(select).toBeDefined();
    expect(select!.props?.value).toBe("auto");
    expect(select!.props?.disabled).toBe(false);
    expect(((select!.props?.options ?? []) as Array<{ value: string }>).map((o) => o.value)).toEqual([
      "auto",
      "herdr-core",
      "rex",
      "tmux",
    ]);

    await (select!.props!.onValueChange as (next: string) => Promise<void>)("tmux");
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ backendMode: "auto", defaultLaunchBackend: "tmux" }),
      1,
    );
    expect(mockInvalidateQueries).toHaveBeenCalledTimes(1);
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ["mux", "overview"] });
  });

  it("hides Default launch backend selector when backendMode is restricted to a single backend", async () => {
    for (const mode of ["herdr-core", "rex", "tmux"] as const) {
      mockSettingsState.values = { ...(mockSettingsState.values as Record<string, unknown>), backendMode: mode };
      const tree = await renderSettings();
      const selects = collectElements(tree, (el) => el.type === "SettingsSelect" && el.props?.label === "Default launch backend");
      expect(selects, `backendMode=${mode}`).toEqual([]);
    }
  });

  it("disables Default launch backend selector while settings are saving", async () => {
    mockSettingsState.saving = true;
    const tree = await renderSettings();
    const select = collectElements(tree, (el) => el.type === "SettingsSelect" && el.props?.label === "Default launch backend")[0];
    expect(select?.props?.disabled).toBe(true);
  });
});

describe("MuxSettings Timeline compactTimeline toggle", () => {
  it("renders Timeline section switch wired to compactTimeline and saves updates", async () => {
    const save = mockSettingsState.save as ReturnType<typeof vi.fn>;
    const tree = await renderSettings();
    const section = collectElements(tree, (el) => el.type === "SettingsSection" && el.props?.title === "Timeline")[0];
    expect(section).toBeDefined();
    const toggle = collectElements(
      section,
      (el) => el.type === "SettingsSwitch" && el.props?.label === "Compact tool & thinking activity",
    )[0];
    expect(toggle).toBeDefined();
    expect(toggle!.props?.value).toBe(true);
    expect(toggle!.props?.disabled).toBe(false);

    await (toggle!.props!.onValueChange as (next: boolean) => Promise<void>)(false);
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ compactTimeline: false }),
      1,
    );
    expect(mockInvalidateQueries).toHaveBeenCalledTimes(1);
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ["mux", "overview"] });
  });
});

describe("MuxSettings Notifications toggle (Issue #194)", () => {
  it("renders Notifications section defaulting to enabled, saves updates, and rebases dirty path drafts", async () => {
    const save = mockSettingsState.save as ReturnType<typeof vi.fn>;
    mockSettingsState.revision = "rev-1";
    // Even if an older payload omits notificationsEnabled, the toggle defaults to on.
    const { notificationsEnabled: _omitted, ...withoutNotifications } = mockSettingsState.values as Record<string, unknown>;
    mockSettingsState.values = withoutNotifications;

    const tree = await renderSettings();
    const section = collectElements(tree, (el) => el.type === "SettingsSection" && el.props?.title === "Notifications")[0];
    expect(section).toBeDefined();
    const toggle = collectElements(
      section,
      (el) => el.type === "SettingsSwitch" && el.props?.label === "Native notifications",
    )[0];
    expect(toggle).toBeDefined();
    expect(toggle!.props?.value).toBe(true);
    expect(toggle!.props?.disabled).toBe(false);

    // Edit a path input so the draft is dirty before toggling notifications.
    const hcInput = collectElements(tree, (el) => el.type === "SettingsInput" && el.props?.label === "herdr-core socket path")[0]!;
    (hcInput.props!.onChangeText as (v: string) => void)("/draft.sock");

    const dirtyTree = await renderSettings();
    const dirtyToggle = collectElements(
      dirtyTree,
      (el) => el.type === "SettingsSwitch" && el.props?.label === "Native notifications",
    )[0]!;

    save.mockImplementationOnce(async (nextValues: Record<string, unknown>) => {
      mockSettingsState.revision = "rev-2";
      mockSettingsState.values = nextValues;
      return true;
    });
    await (dirtyToggle.props!.onValueChange as (next: boolean) => Promise<void>)(false);
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ notificationsEnabled: false }),
      "rev-1",
    );
    expect(mockInvalidateQueries).toHaveBeenCalledTimes(1);
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ["mux", "overview"] });

    // Dirty path draft rebased cleanly onto rev-2 without showing a stale conflict banner.
    const afterToggle = await renderSettings();
    expect(collectElements(afterToggle, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")).toEqual([]);
    const applyAction = collectElements(afterToggle, (el) => el.type === "SettingsAction" && el.props?.label === "Apply paths")[0]!;
    expect(applyAction.props?.disabled).toBe(false);
  });
});

describe("MuxSettings Experimental preferHookStatus toggle", () => {
  it("renders Experimental section between Notifications and Pi companion / Diagnostics, defaults to false, saves updates, and rebases dirty path drafts", async () => {
    const save = mockSettingsState.save as ReturnType<typeof vi.fn>;
    mockSettingsState.revision = "rev-1";
    // Even if an older payload omits preferHookStatus, the switch must default to false.
    const { preferHookStatus: _omitted, ...withoutPreferHookStatus } = mockSettingsState.values as Record<string, unknown>;
    mockSettingsState.values = withoutPreferHookStatus;

    const tree = await renderSettings();
    const sectionTitles = collectElements(tree, (el) => el.type === "SettingsSection").map((el) => el.props?.title);
    const notifIdx = sectionTitles.indexOf("Notifications");
    const expIdx = sectionTitles.indexOf("Experimental");
    const piIdx = sectionTitles.indexOf("Pi input companion");
    const diagIdx = sectionTitles.indexOf("Diagnostics");
    expect(notifIdx).toBeGreaterThanOrEqual(0);
    expect(expIdx).toBeGreaterThan(notifIdx);
    expect(piIdx).toBeGreaterThan(expIdx);
    expect(diagIdx).toBeGreaterThan(expIdx);

    const section = collectElements(tree, (el) => el.type === "SettingsSection" && el.props?.title === "Experimental")[0]!;
    const toggle = collectElements(
      section,
      (el) => el.type === "SettingsSwitch" && el.props?.label === "Hook-first status detection (Experimental)",
    )[0]!;
    expect(toggle).toBeDefined();
    expect(toggle.props?.value).toBe(false);
    expect(toggle.props?.disabled).toBe(false);
    const hint = String(toggle.props?.hint ?? "");
    expect(hint).toContain("validated local lifecycle hook events");
    expect(hint).toContain("screen detection");
    expect(hint).toContain("optional hooks");

    // Edit a path input so the draft is dirty before toggling preferHookStatus.
    const hcInput = collectElements(tree, (el) => el.type === "SettingsInput" && el.props?.label === "herdr-core socket path")[0]!;
    (hcInput.props!.onChangeText as (v: string) => void)("/draft.sock");

    const dirtyTree = await renderSettings();
    const dirtyToggle = collectElements(
      dirtyTree,
      (el) => el.type === "SettingsSwitch" && el.props?.label === "Hook-first status detection (Experimental)",
    )[0]!;

    save.mockImplementationOnce(async (nextValues: Record<string, unknown>) => {
      mockSettingsState.revision = "rev-2";
      mockSettingsState.values = nextValues;
      return true;
    });
    await (dirtyToggle.props!.onValueChange as (next: boolean) => Promise<void>)(true);
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ preferHookStatus: true }),
      "rev-1",
    );
    expect(mockInvalidateQueries).toHaveBeenCalledTimes(1);
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ["mux", "overview"] });

    // Dirty path draft rebased cleanly onto rev-2 without showing a stale conflict banner.
    const afterToggle = await renderSettings();
    expect(collectElements(afterToggle, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")).toEqual([]);
    const updatedToggle = collectElements(
      afterToggle,
      (el) => el.type === "SettingsSwitch" && el.props?.label === "Hook-first status detection (Experimental)",
    )[0]!;
    expect(updatedToggle.props?.value).toBe(true);

    // Disables while settings are saving.
    mockSettingsState.saving = true;
    const savingTree = await renderSettings();
    const savingToggle = collectElements(
      savingTree,
      (el) => el.type === "SettingsSwitch" && el.props?.label === "Hook-first status detection (Experimental)",
    )[0]!;
    expect(savingToggle.props?.disabled).toBe(true);
  });
});

describe("MuxSettings draft revision conflict handling (Issue #154)", () => {
  it("uses Paseo's revision-checked settings write RPC contract (requires revision and models conflict responses)", () => {
    const rpc = settingsRpc(muxSettings.id);
    expect(rpc.write.name).toBe("settings.mux-connection.write");
    expect(rpc.write.input.safeParse({ values: {} }).success).toBe(false);
    expect(rpc.write.input.safeParse({ revision: "rev-1", values: { backendMode: "auto" } }).success).toBe(true);
    expect(rpc.write.output.safeParse({ status: "conflict", error: "Settings changed elsewhere" }).success).toBe(true);
    expect(rpc.write.output.safeParse({ status: "saved", revision: "rev-2", values: { backendMode: "auto" } }).success).toBe(true);
  });

  it("reconcilePathsDraft auto-syncs clean drafts, preserves dirty conflicts, and rebases same-form non-path saves", () => {
    const base = {
      revision: "rev-1",
      baseHerdrCoreSocket: "/v1.sock",
      baseRexBin: "/v1/rex",
      herdrCoreSocket: "/v1.sock",
      rexBin: "/v1/rex",
      syncKey: 0,
      rebaseFromRevision: null,
    };

    // Unedited draft auto-syncs to newer server path values and increments syncKey.
    const synced = reconcilePathsDraft(base, {
      revision: "rev-2",
      values: { herdrCoreSocketPath: "/v2.sock", rexBin: "/v1/rex" },
    });
    expect(synced).toEqual({
      revision: "rev-2",
      baseHerdrCoreSocket: "/v2.sock",
      baseRexBin: "/v1/rex",
      herdrCoreSocket: "/v2.sock",
      rexBin: "/v1/rex",
      syncKey: 1,
      rebaseFromRevision: null,
    });

    // Unedited draft with unchanged server paths advances revision without remounting inputs.
    const syncedSamePaths = reconcilePathsDraft(base, {
      revision: "rev-2",
      values: { herdrCoreSocketPath: "/v1.sock", rexBin: "/v1/rex" },
    });
    expect(syncedSamePaths.revision).toBe("rev-2");
    expect(syncedSamePaths.syncKey).toBe(0);

    // Dirty draft facing an external revision bump keeps its original revision (conflict).
    const dirty = { ...base, herdrCoreSocket: "/local.sock" };
    const stale = reconcilePathsDraft(dirty, {
      revision: "rev-2",
      values: { herdrCoreSocketPath: "/remote.sock", rexBin: "/v1/rex" },
    });
    expect(stale.revision).toBe("rev-1");
    expect(stale.herdrCoreSocket).toBe("/local.sock");

    // Dirty draft after this form's own non-path toggle rebases when server paths did not change.
    const rebased = reconcilePathsDraft(
      { ...dirty, rebaseFromRevision: "rev-1" },
      { revision: "rev-2", values: { herdrCoreSocketPath: "/v1.sock", rexBin: "/v1/rex" } },
    );
    expect(rebased.revision).toBe("rev-2");
    expect(rebased.herdrCoreSocket).toBe("/local.sock");
    expect(rebased.rebaseFromRevision).toBeNull();

    // Even with rebaseFromRevision set, if server paths changed concurrently, keep conflict.
    const serverPathsMoved = reconcilePathsDraft(
      { ...dirty, rebaseFromRevision: "rev-1" },
      { revision: "rev-2", values: { herdrCoreSocketPath: "/remote.sock", rexBin: "/v1/rex" } },
    );
    expect(serverPathsMoved.revision).toBe("rev-1");
    expect(serverPathsMoved.rebaseFromRevision).toBeNull();
  });

  it("auto-syncs an unedited draft when newer server settings arrive so Apply paths stays hidden and inputs refresh", async () => {
    mockSettingsState.revision = "rev-1";
    mockSettingsState.values = {
      ...(mockSettingsState.values as Record<string, unknown>),
      herdrCoreSocketPath: "/old.sock",
      rexBin: "/old/rex",
    };

    const initialTree = await renderSettings();
    const initialHcInput = collectElements(initialTree, (el) => el.type === "SettingsInput" && el.props?.label === "herdr-core socket path")[0]!;
    expect(initialHcInput.props?.initialValue).toBe("/old.sock");
    expect(initialHcInput.key).toBe("herdr-core-socket:0");
    expect(collectElements(initialTree, (el) => el.type === "SettingsAction" && el.props?.label === "Apply paths")).toEqual([]);

    // Newer config arrives from server while user never touched the inputs.
    mockSettingsState.revision = "rev-2";
    mockSettingsState.values = {
      ...(mockSettingsState.values as Record<string, unknown>),
      herdrCoreSocketPath: "/newer.sock",
      rexBin: "/newer/rex",
    };

    const syncedTree = await renderSettings();
    const syncedHcInput = collectElements(syncedTree, (el) => el.type === "SettingsInput" && el.props?.label === "herdr-core socket path")[0]!;
    const syncedRexInput = collectElements(syncedTree, (el) => el.type === "SettingsInput" && el.props?.label === "Rex binary path (Experimental)")[0]!;

    expect(syncedHcInput.props?.initialValue).toBe("/newer.sock");
    expect(syncedHcInput.key).toBe("herdr-core-socket:1");
    expect(syncedRexInput.props?.initialValue).toBe("/newer/rex");
    expect(syncedRexInput.key).toBe("rex-bin:1");
    expect(collectElements(syncedTree, (el) => el.type === "SettingsAction" && el.props?.label === "Apply paths")).toEqual([]);
    expect(collectElements(syncedTree, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")).toEqual([]);
  });

  it("shows Rex binary path auto-discovery hint and detected path/version from mux.rex.status", async () => {
    mockRexStatusFn.mockResolvedValueOnce({
      resolvedPath: "~/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex",
      version: "rex 1.0.1",
    });

    await renderSettings();
    await Promise.resolve();
    const tree = await renderSettings();
    const rexInput = collectElements(tree, (el) => el.type === "SettingsInput" && el.props?.label === "Rex binary path (Experimental)")[0]!;
    expect(rexInput.props?.hint).toContain("PATH, ~/.local/bin/rex, and macOS Rex Server.app");
    expect(rexInput.props?.hint).toContain("Detected: ~/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex (rex 1.0.1)");
  });

  it("refuses to overwrite newer server config when a dirty draft is stale, shows a conflict banner, and recovers on Reload latest", async () => {
    const save = mockSettingsState.save as ReturnType<typeof vi.fn>;
    const reload = mockSettingsState.reload as ReturnType<typeof vi.fn>;
    mockSettingsState.revision = "rev-1";
    mockSettingsState.values = {
      ...(mockSettingsState.values as Record<string, unknown>),
      herdrCoreSocketPath: "/v1.sock",
      rexBin: "/v1/rex",
    };

    const tree1 = await renderSettings();
    const hcInput1 = collectElements(tree1, (el) => el.type === "SettingsInput" && el.props?.label === "herdr-core socket path")[0]!;
    // User edits herdr-core socket path locally against rev-1.
    (hcInput1.props!.onChangeText as (v: string) => void)("/local-draft.sock");

    // Server config changes elsewhere to rev-2 before user saves.
    mockSettingsState.revision = "rev-2";
    mockSettingsState.values = {
      ...(mockSettingsState.values as Record<string, unknown>),
      herdrCoreSocketPath: "/remote-newer.sock",
      rexBin: "/remote-newer/rex",
    };

    const conflictTree = await renderSettings();
    const applyAction = collectElements(conflictTree, (el) => el.type === "SettingsAction" && el.props?.label === "Apply paths")[0]!;
    expect(applyAction.props?.disabled).toBe(true);
    expect(applyAction.props?.hint).toContain("Settings changed elsewhere");

    // Even if onPress is invoked directly, save() refuses to call settings.save with the newer revision.
    await (applyAction.props!.onPress as () => Promise<void>)();
    expect(save).not.toHaveBeenCalled();

    // Conflict Banner is visible with a Reload latest action.
    const banner = collectElements(conflictTree, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")[0];
    expect(banner).toBeDefined();
    expect(textContent(banner)).toContain("Settings changed elsewhere");
    const reloadBtn = collectElements(banner, (el) => el.type === "Pressable" && el.props?.accessibilityRole === "button")[0]!;
    expect(textContent(reloadBtn)).toBe("Reload latest");

    // Clicking Reload latest reloads from server, updates inputs to rev-2 values, and clears the conflict banner.
    await (reloadBtn.props!.onPress as () => Promise<void>)();
    expect(reload).toHaveBeenCalledOnce();

    const reloadedTree = await renderSettings();
    expect(collectElements(reloadedTree, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")).toEqual([]);
    const reloadedHcInput = collectElements(reloadedTree, (el) => el.type === "SettingsInput" && el.props?.label === "herdr-core socket path")[0]!;
    const reloadedRexInput = collectElements(reloadedTree, (el) => el.type === "SettingsInput" && el.props?.label === "Rex binary path (Experimental)")[0]!;
    expect(reloadedHcInput.props?.initialValue).toBe("/remote-newer.sock");
    expect(reloadedRexInput.props?.initialValue).toBe("/remote-newer/rex");

    // Subsequent edits save against rev-2 (draft.revision).
    (reloadedHcInput.props!.onChangeText as (v: string) => void)("  /final.sock  ");
    const editedTree = await renderSettings();
    const saveAction = collectElements(editedTree, (el) => el.type === "SettingsAction" && el.props?.label === "Apply paths")[0]!;
    expect(saveAction.props?.disabled).toBe(false);

    save.mockImplementationOnce(async (nextValues: Record<string, unknown>) => {
      mockSettingsState.revision = "rev-3";
      mockSettingsState.values = nextValues;
      return true;
    });
    await (saveAction.props!.onPress as () => Promise<void>)();
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ herdrCoreSocketPath: "/final.sock", rexBin: "/remote-newer/rex" }),
      "rev-2",
    );
    expect(mockInvalidateQueries).toHaveBeenCalledTimes(1);
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ["mux", "overview"] });

    // After our own successful save advances revision to rev-3, no false conflict banner appears and Apply paths hides again.
    const afterSaveTree = await renderSettings();
    expect(collectElements(afterSaveTree, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")).toEqual([]);
    expect(collectElements(afterSaveTree, (el) => el.type === "SettingsAction" && el.props?.label === "Apply paths")).toEqual([]);
  });

  it("handles server-side conflict rejection without invalidating queries and offers Reload latest", async () => {
    const save = mockSettingsState.save as ReturnType<typeof vi.fn>;
    const reload = mockSettingsState.reload as ReturnType<typeof vi.fn>;
    mockSettingsState.revision = "rev-1";
    mockSettingsState.values = {
      ...(mockSettingsState.values as Record<string, unknown>),
      herdrCoreSocketPath: "/v1.sock",
      rexBin: "",
    };

    const tree1 = await renderSettings();
    const hcInput = collectElements(tree1, (el) => el.type === "SettingsInput" && el.props?.label === "herdr-core socket path")[0]!;
    (hcInput.props!.onChangeText as (v: string) => void)("/my-edit.sock");

    const editedTree = await renderSettings();
    const applyAction = collectElements(editedTree, (el) => el.type === "SettingsAction" && el.props?.label === "Apply paths")[0]!;

    // Server rejects rev-1 because another client already wrote rev-2 (client hasn't fetched rev-2 yet).
    save.mockImplementationOnce(async () => {
      mockSettingsState.saveError = "Settings were updated elsewhere. Reload and try again.";
      return false;
    });
    await (applyAction.props!.onPress as () => Promise<void>)();
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ herdrCoreSocketPath: "/my-edit.sock" }),
      "rev-1",
    );
    expect(mockInvalidateQueries).not.toHaveBeenCalled();

    const rejectedTree = await renderSettings();
    const alerts = collectElements(rejectedTree, (el) => el.type === "Text" && el.props?.accessibilityRole === "alert");
    expect(alerts.some((el) => textContent(el).includes("Settings were updated elsewhere"))).toBe(true);
    const reloadBtn = collectElements(
      rejectedTree,
      (el) => el.type === "Pressable" && el.props?.accessibilityRole === "button" && textContent(el) === "Reload latest",
    )[0];
    expect(reloadBtn).toBeDefined();

    reload.mockImplementationOnce(async () => {
      mockSettingsState.revision = "rev-2";
      mockSettingsState.saveError = null;
      mockSettingsState.values = {
        ...(mockSettingsState.values as Record<string, unknown>),
        herdrCoreSocketPath: "/server-v2.sock",
      };
    });
    await (reloadBtn!.props!.onPress as () => Promise<void>)();
    expect(reload).toHaveBeenCalledOnce();

    const afterReloadTree = await renderSettings();
    const refreshedInput = collectElements(afterReloadTree, (el) => el.type === "SettingsInput" && el.props?.label === "herdr-core socket path")[0]!;
    expect(refreshedInput.props?.initialValue).toBe("/server-v2.sock");
  });

  it("rebases a dirty path draft after a same-form toggle save, but flags an external non-path revision bump as stale", async () => {
    const save = mockSettingsState.save as ReturnType<typeof vi.fn>;
    mockSettingsState.revision = "rev-1";

    const tree1 = await renderSettings();
    const hcInput = collectElements(tree1, (el) => el.type === "SettingsInput" && el.props?.label === "herdr-core socket path")[0]!;
    (hcInput.props!.onChangeText as (v: string) => void)("/in-progress.sock");

    const dirtyTree = await renderSettings();
    const timelineSwitch = collectElements(
      dirtyTree,
      (el) => el.type === "SettingsSwitch" && el.props?.label === "Compact tool & thinking activity",
    )[0]!;

    // Local toggle succeeds and bumps revision to rev-2 without changing paths.
    save.mockImplementationOnce(async (nextValues: Record<string, unknown>) => {
      mockSettingsState.revision = "rev-2";
      mockSettingsState.values = nextValues;
      return true;
    });
    await (timelineSwitch.props!.onValueChange as (next: boolean) => Promise<void>)(false);

    const afterLocalToggle = await renderSettings();
    expect(collectElements(afterLocalToggle, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")).toEqual([]);
    const applyAfterLocal = collectElements(afterLocalToggle, (el) => el.type === "SettingsAction" && el.props?.label === "Apply paths")[0]!;
    expect(applyAfterLocal.props?.disabled).toBe(false);

    // Now an external revision bump to rev-3 arrives (not triggered by this form) -> conflict banner appears.
    mockSettingsState.revision = "rev-3";
    mockSettingsState.values = { ...(mockSettingsState.values as Record<string, unknown>), enableClaude: false };

    const afterExternalBump = await renderSettings();
    const banner = collectElements(afterExternalBump, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")[0];
    expect(banner).toBeDefined();
    expect(textContent(banner)).toContain("Settings changed elsewhere");
    const applyAfterExternal = collectElements(afterExternalBump, (el) => el.type === "SettingsAction" && el.props?.label === "Apply paths")[0]!;
    expect(applyAfterExternal.props?.disabled).toBe(true);
  });

  it("describes both PATH and standard install locations in the Rex binary path hint (QA-25)", async () => {
    const tree = await renderSettings();
    const rexInput = collectElements(tree, (el) => el.type === "SettingsInput" && el.props?.label === "Rex binary path (Experimental)")[0]!;
    const hint = String(rexInput.props?.hint ?? "");
    expect(hint).toContain("PATH");
    expect(hint).toContain("auto-discovers");
    expect(hint).toContain("Rex Server.app");
    expect(hint).toContain("~/.local/bin/rex");
    expect(hint).not.toContain("Empty uses rex on PATH.");
  });
});

describe("MuxSettings Remote host aliases (#248)", () => {
  it("lists, adds, and removes machine -> serverId aliases, excludes current host, flags missing/self aliases, and rebases dirty path drafts", async () => {
    const save = mockSettingsState.save as ReturnType<typeof vi.fn>;
    mockSettingsState.revision = "rev-1";
    mockSettingsState.values = {
      ...(mockSettingsState.values as Record<string, unknown>),
      remoteHostAliases: {
        ghost: "srv_missing",
        selfBad: "srv_local",
      },
    };
    mockHosts = [
      { serverId: "srv_local", label: "MacBook Pro", status: "online" },
      { serverId: "srv_box", label: "My Home Server", status: "online" },
      { serverId: "srv_off", label: "Sleeping Box", status: "offline" },
    ];
    const currentHost = { id: "srv_local", label: "MacBook Pro" };

    const tree1 = await renderSettings(undefined, currentHost);
    const section1 = collectElements(tree1, (el) => el.type === "SettingsSection" && el.props?.title === "Remote host aliases")[0]!;
    expect(section1).toBeDefined();

    // Existing stale/self aliases render with clear diagnostic hints.
    const ghostRow = collectElements(section1, (el) => el.type === "SettingsRow" && el.props?.label === "ghost")[0]!;
    expect(ghostRow.props?.hint).toContain("Host not configured (srv_missing)");
    const selfRow = collectElements(section1, (el) => el.type === "SettingsRow" && el.props?.label === "selfBad")[0]!;
    expect(selfRow.props?.hint).toContain("Points to this host (srv_local)");

    // Host selector excludes `srv_local` and starts unselected (never auto-saves).
    const hostSelect = collectElements(section1, (el) => el.type === "SettingsSelect" && el.props?.label === "Paseo host")[0]!;
    const optionValues = ((hostSelect.props?.options ?? []) as Array<{ value: string }>).map((o) => o.value);
    expect(optionValues).toEqual(["", "srv_box", "srv_off"]);
    expect(optionValues).not.toContain("srv_local");
    const addAction1 = collectElements(section1, (el) => el.type === "SettingsAction" && el.props?.label === "Add alias")[0]!;
    expect(addAction1.props?.disabled).toBe(true);

    // Dirty path draft should rebase cleanly when adding an alias.
    const hcInput = collectElements(tree1, (el) => el.type === "SettingsInput" && el.props?.label === "herdr-core socket path")[0]!;
    (hcInput.props!.onChangeText as (v: string) => void)("/in-progress.sock");

    // Enter machine name + pick `srv_box` (still does NOT save until confirmed).
    const machineInput = collectElements(section1, (el) => el.type === "SettingsInput" && el.props?.label === "Remote machine name")[0]!;
    (machineInput.props!.onChangeText as (v: string) => void)("yue@100.112.26.64");
    (hostSelect.props!.onValueChange as (v: string) => void)("srv_box");
    expect(save).not.toHaveBeenCalled();

    const tree2 = await renderSettings(undefined, currentHost);
    const section2 = collectElements(tree2, (el) => el.type === "SettingsSection" && el.props?.title === "Remote host aliases")[0]!;
    const addAction2 = collectElements(section2, (el) => el.type === "SettingsAction" && el.props?.label === "Add alias")[0]!;
    expect(addAction2.props?.disabled).toBe(false);

    save.mockImplementationOnce(async (nextValues: Record<string, unknown>) => {
      mockSettingsState.revision = "rev-2";
      mockSettingsState.values = nextValues;
      return true;
    });
    await (addAction2.props!.onPress as () => Promise<void>)();
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        remoteHostAliases: {
          ghost: "srv_missing",
          selfBad: "srv_local",
          "yue@100.112.26.64": "srv_box",
        },
      }),
      "rev-1",
    );

    // After saving, dirty path draft rebased onto rev-2 (no stale conflict banner) and the new alias is listed.
    const tree3 = await renderSettings(undefined, currentHost);
    expect(collectElements(tree3, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")).toEqual([]);
    const section3 = collectElements(tree3, (el) => el.type === "SettingsSection" && el.props?.title === "Remote host aliases")[0]!;
    const addedRow = collectElements(section3, (el) => el.type === "SettingsRow" && el.props?.label === "yue@100.112.26.64")[0]!;
    expect(addedRow.props?.hint).toBe("My Home Server (srv_box)");

    // Removing the self-pointing alias saves without it.
    const selfRow3 = collectElements(section3, (el) => el.type === "SettingsRow" && el.props?.label === "selfBad")[0]!;
    const removeSelfBtn = collectElements(selfRow3, (el) => el.type === "Pressable" && el.props?.accessibilityRole === "button")[0]!;
    save.mockImplementationOnce(async (nextValues: Record<string, unknown>) => {
      mockSettingsState.revision = "rev-3";
      mockSettingsState.values = nextValues;
      return true;
    });
    await (removeSelfBtn.props!.onPress as () => Promise<void>)();
    expect(save).toHaveBeenLastCalledWith(
      expect.objectContaining({
        remoteHostAliases: {
          ghost: "srv_missing",
          "yue@100.112.26.64": "srv_box",
        },
      }),
      "rev-2",
    );
  });
});

describe("MuxSettings on-demand Health Check", () => {
  function sampleDiagnostics(overrides: Record<string, unknown> = {}) {
    return {
      pluginVersion: "0.6.4",
      nodeVersion: "v22.14.0",
      piEnabled: true,
      enabledHarnesses: { claude: true, codex: true, agy: false, pi: true, generic: true },
      backend: { connected: true, version: "tmux 3.4", error: null },
      companion: { state: "missing", path: "~/.pi/agent/extensions/paseo-mux-pi-input.ts" },
      companions: { pi: { state: "missing", path: "~/.pi/agent/extensions/paseo-mux-pi-input.ts" } },
      sessionHooks: {
        claude: { state: "not_installed", available: true },
        codex: { state: "outdated", available: true },
        agy: { state: "not_installed", available: true },
      },
      paseoUsageGuard: {
        configPath: "~/.paseo/config.json",
        usageEnabled: false,
        safe: true,
        warning: null,
      },
      backends: {
        mode: "auto",
        herdrCore: {
          enabled: true,
          available: false,
          reason: "not_running",
          configured: false,
          wasAvailable: false,
          version: null,
          terminals: 0,
          error: "socket missing",
        },
        rex: {
          enabled: true,
          available: false,
          reason: "not_installed",
          configured: false,
          wasAvailable: false,
          version: null,
          sessions: 0,
          error: "rex not found",
        },
        tmux: {
          enabled: true,
          available: true,
          reason: "ready",
          configured: false,
          wasAvailable: true,
          version: "3.4",
          sessions: 2,
          error: null,
        },
      },
      cliVersions: {
        paseo: "0.21.0",
        backends: { herdrCore: null, rex: null, tmux: "tmux 3.4" },
        agents: { claude: "2.1.0", codex: null, agy: "1.4.2", pi: "0.55.0" },
      },
      compatWarnings: [],
      agents: [],
      counts: { agents: 0, inputReady: 0, degraded: 0, readOnly: 0, unknown: 0 },
      ...overrides,
    };
  }

  it("does not run on mount, runs on Run check click, renders all 4 groups, and copies session hook command with no hook install button", async () => {
    const initialTree = await renderSettings();
    expect(mockRpcFn).not.toHaveBeenCalled();

    const diagSection = collectElements(initialTree, (el) => el.type === "SettingsSection" && el.props?.title === "Diagnostics")[0]!;
    const runAction = collectElements(diagSection, (el) => el.type === "SettingsAction" && el.props?.label === "Health check")[0]!;
    expect(runAction.props?.actionLabel).toBe("Run check");
    expect(textContent(diagSection)).not.toContain("ENVIRONMENT");

    mockRpcFn.mockResolvedValueOnce(sampleDiagnostics());
    await (runAction.props!.onPress as () => Promise<void>)();
    expect(mockRpcFn).toHaveBeenCalledTimes(1);
    expect(mockRpcFn).toHaveBeenCalledWith({});

    const checkedTree = await renderSettings();
    const checkedDiag = collectElements(checkedTree, (el) => el.type === "SettingsSection" && el.props?.title === "Diagnostics")[0]!;
    const headers = collectElements(
      checkedDiag,
      (el) => el.type === "Text" && el.props?.accessibilityRole === "header",
    ).map(textContent);
    expect(headers).toEqual(["ENVIRONMENT", "TERMINAL BACKENDS", "AGENTS", "CONFIGURATION"]);

    const txt = textContent(checkedDiag);
    expect(txt).toContain("Mux plugin");
    expect(txt).toContain("0.6.4");
    expect(txt).toContain("v22.14.0");
    expect(txt).toContain("Not running");
    expect(txt).toContain("Not installed");
    expect(txt).toContain("Available");
    expect(txt).toContain("Version not detected");
    expect(txt).toContain("Optional hook not installed");
    expect(txt).toContain("Session hook outdated");
    expect(txt).toContain("Install or update it from Settings → Plugins → Mux → Session hooks");
    expect(txt).toContain("node plugin/scripts/install-tmux-hooks.mjs --optional");
    expect(txt).toContain("Usage polling is disabled in ~/.paseo/config.json.");

    // Hook controls are copy-only: never offer an install/update button for hooks.
    const diagButtons = collectElements(
      checkedDiag,
      (el) => el.type === "Pressable" && el.props?.accessibilityRole === "button",
    );
    const copyClaudeBtn = diagButtons.find(
      (el) => el.props?.accessibilityLabel === "Copy session hook command for Claude Code",
    );
    expect(copyClaudeBtn).toBeDefined();
    expect(textContent(copyClaudeBtn)).toBe("Copy command");
    expect(diagButtons.some((el) => /install.*hook|update.*hook/i.test(String(el.props?.accessibilityLabel ?? "")))).toBe(false);

    (copyClaudeBtn!.props!.onPress as () => void)();
    await Promise.resolve();
    expect(mockCopyText).toHaveBeenCalledExactlyOnceWith("node plugin/scripts/install-tmux-hooks.mjs --optional");

    const afterCopyTree = await renderSettings();
    const afterCopyDiag = collectElements(afterCopyTree, (el) => el.type === "SettingsSection" && el.props?.title === "Diagnostics")[0]!;
    const copiedBtn = collectElements(
      afterCopyDiag,
      (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Copy session hook command for Claude Code",
    )[0];
    expect(textContent(copiedBtn)).toBe("Copied");
  });

  it("supports companion Install, Update, and Replace-with-confirmation inside Health Check and refreshes diagnostics on success", async () => {
    // 1) Missing companion -> Install button triggers install and refreshes diagnostics onSuccess
    mockRpcFn.mockResolvedValueOnce(
      sampleDiagnostics({
        companions: { pi: { state: "missing", path: "~/.pi/agent/extensions/paseo-mux-pi-input.ts" } },
      }),
    );
    const tree1 = await renderSettings();
    const run1 = collectElements(tree1, (el) => el.type === "SettingsAction" && el.props?.label === "Health check")[0]!;
    await (run1.props!.onPress as () => Promise<void>)();

    const missingTree = await renderSettings();
    const diagMissing = collectElements(missingTree, (el) => el.type === "SettingsSection" && el.props?.title === "Diagnostics")[0]!;
    const installBtn = collectElements(
      diagMissing,
      (el) => el.type === "Pressable" && el.props?.accessibilityRole === "button" && textContent(el) === "Install",
    )[0];
    expect(installBtn).toBeDefined();

    (installBtn!.props!.onPress as () => void)();
    expect(mockInstallState.mutate).toHaveBeenCalledWith("install", expect.objectContaining({ onSuccess: expect.any(Function) }));

    // Simulate onSuccess refreshing diagnostics to "outdated"
    mockRpcFn.mockResolvedValueOnce(
      sampleDiagnostics({
        companions: { pi: { state: "outdated", path: "~/.pi/agent/extensions/paseo-mux-pi-input.ts" } },
      }),
    );
    const installOpts = mockInstallState.mutate.mock.calls[0]![1] as { onSuccess?: () => void };
    installOpts.onSuccess?.();
    await Promise.resolve();
    expect(mockRpcFn).toHaveBeenCalledTimes(2);

    // 2) Outdated companion -> Update button
    const outdatedTree = await renderSettings();
    const diagOutdated = collectElements(outdatedTree, (el) => el.type === "SettingsSection" && el.props?.title === "Diagnostics")[0]!;
    const updateBtn = collectElements(
      diagOutdated,
      (el) => el.type === "Pressable" && el.props?.accessibilityRole === "button" && textContent(el) === "Update",
    )[0];
    expect(updateBtn).toBeDefined();

    // 3) Foreign companion -> Replace requires inline confirmation Banner (never auto-replaces)
    mockRpcFn.mockResolvedValueOnce(
      sampleDiagnostics({
        companions: { pi: { state: "foreign", path: "~/.pi/agent/extensions/paseo-mux-pi-input.ts" } },
      }),
    );
    const runForeign = collectElements(outdatedTree, (el) => el.type === "SettingsAction" && el.props?.label === "Health check")[0]!;
    await (runForeign.props!.onPress as () => Promise<void>)();

    const foreignTree = await renderSettings();
    const diagForeign = collectElements(foreignTree, (el) => el.type === "SettingsSection" && el.props?.title === "Diagnostics")[0]!;
    const replaceTrigger = collectElements(
      diagForeign,
      (el) => el.type === "Pressable" && el.props?.accessibilityRole === "button" && textContent(el) === "Replace",
    )[0];
    expect(replaceTrigger).toBeDefined();
    mockInstallState.mutate.mockClear();
    (replaceTrigger!.props!.onPress as () => void)();
    expect(mockInstallState.mutate).not.toHaveBeenCalled();

    const confirmTree = await renderSettings();
    const diagConfirm = collectElements(confirmTree, (el) => el.type === "SettingsSection" && el.props?.title === "Diagnostics")[0]!;
    const confirmBanner = collectElements(diagConfirm, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")[0];
    expect(confirmBanner).toBeDefined();
    expect(textContent(confirmBanner)).toContain("Replace existing file?");
    const confirmBtn = collectElements(
      confirmBanner,
      (el) => el.type === "Pressable" && el.props?.accessibilityRole === "button" && textContent(el) === "Replace",
    )[0];
    expect(confirmBtn).toBeDefined();
    (confirmBtn!.props!.onPress as () => void)();
    expect(mockInstallState.mutate).toHaveBeenCalledWith("replace", expect.objectContaining({ onSuccess: expect.any(Function) }));
  });

  it("renders Health Check cleanly in compact (390px) layout with stacked hook command box", async () => {
    mockRpcFn.mockResolvedValueOnce(sampleDiagnostics());
    const initialTree = await renderSettings({ compact: true });
    const runAction = collectElements(initialTree, (el) => el.type === "SettingsAction" && el.props?.label === "Health check")[0]!;
    await (runAction.props!.onPress as () => Promise<void>)();

    const compactTree = await renderSettings({ compact: true });
    const diag = collectElements(compactTree, (el) => el.type === "SettingsSection" && el.props?.title === "Diagnostics")[0]!;
    const codeBoxes = collectElements(
      diag,
      (el) =>
        el.type === "View" &&
        Array.isArray(el.props?.style) &&
        el.props.style.some(
          (entry) =>
            entry &&
            typeof entry === "object" &&
            (entry as { flexDirection?: string }).flexDirection === "column" &&
            (entry as { alignItems?: string }).alignItems === "stretch",
        ),
    );
    expect(codeBoxes.length).toBeGreaterThan(0);
    expect(textContent(codeBoxes[0])).toContain("node plugin/scripts/install-tmux-hooks.mjs --optional");
  });

  it("labels Rex and Generic as Experimental in Settings selects, Rex binary path, and Health Check without changing option values", async () => {
    const tree = await renderSettings();
    const backendModeSelect = collectElements(tree, (el) => el.type === "SettingsSelect" && el.props?.label === "Backend mode")[0]!;
    expect(backendModeSelect.props?.options).toEqual([
      { label: "Auto (herdr-core + Rex (Experimental) + tmux)", value: "auto" },
      { label: "herdr-core only", value: "herdr-core" },
      { label: "Rex (Experimental) only", value: "rex" },
      { label: "tmux only", value: "tmux" },
    ]);

    const launchSelect = collectElements(tree, (el) => el.type === "SettingsSelect" && el.props?.label === "Default launch backend")[0]!;
    expect(launchSelect.props?.options).toEqual([
      { label: "Auto (herdr-core → tmux → Rex (Experimental))", value: "auto" },
      { label: "herdr-core", value: "herdr-core" },
      { label: "Rex (Experimental)", value: "rex" },
      { label: "tmux", value: "tmux" },
    ]);

    mockRpcFn.mockResolvedValueOnce(
      sampleDiagnostics({
        compatWarnings: [
          { dependency: "generic", baseline: "1.0", detected: "0.9", reason: "older", message: "Generic screen sample warning." },
        ],
      }),
    );
    const runAction = collectElements(tree, (el) => el.type === "SettingsAction" && el.props?.label === "Health check")[0]!;
    await (runAction.props!.onPress as () => Promise<void>)();

    const checkedTree = await renderSettings({ compact: true });
    const diag = collectElements(checkedTree, (el) => el.type === "SettingsSection" && el.props?.title === "Diagnostics")[0]!;
    const diagText = textContent(diag);
    expect(diagText).toContain("RexExperimental");
    expect(diagText).toContain("GenericExperimental");
  });

  it("offers one-click Disable usage polling in Diagnostics/Health Check only on click, shows restart notice on success, and manual instructions on refusal", async () => {
    mockRpcFn.mockResolvedValueOnce(
      sampleDiagnostics({
        paseoUsageGuard: {
          configPath: "~/.paseo/config.json",
          usageEnabled: "default",
          safe: false,
          warning: "Paseo daemon usage polling is active by default.",
        },
      }),
    );

    const initialTree = await renderSettings();
    expect(mockDisableUsageGuardFn).not.toHaveBeenCalled();

    const runAction = collectElements(initialTree, (el) => el.type === "SettingsAction" && el.props?.label === "Health check")[0]!;
    await (runAction.props!.onPress as () => Promise<void>)();
    expect(mockDisableUsageGuardFn).not.toHaveBeenCalled();

    const warnTree = await renderSettings();
    const diag = collectElements(warnTree, (el) => el.type === "SettingsSection" && el.props?.title === "Diagnostics")[0]!;
    const disableBtns = collectElements(
      diag,
      (el) => el.type === "Pressable" && el.props?.accessibilityRole === "button" && textContent(el) === "Disable usage polling",
    );
    expect(disableBtns.length).toBeGreaterThanOrEqual(1);

    // 1) Refused response -> shows manual instructions and keeps button retryable ("Try again").
    mockDisableUsageGuardFn.mockResolvedValueOnce({
      status: "refused",
      configPath: "/home/u/.paseo/config.json",
      backupPath: null,
      reason: "invalid_json",
      message: 'Could not parse /home/u/.paseo/config.json as valid JSON; file was left untouched. Edit it manually to set "daemon": { "usage": { "enabled": false } }, then restart the Paseo daemon.',
      guard: { configPath: "/home/u/.paseo/config.json", usageEnabled: "default", safe: false, warning: "active" },
    });
    await (disableBtns[0]!.props!.onPress as () => Promise<void>)();
    expect(mockDisableUsageGuardFn).toHaveBeenCalledTimes(1);

    const refusedTree = await renderSettings();
    const refusedText = textContent(refusedTree);
    expect(refusedText).toContain("left untouched");
    expect(refusedText).toContain('"enabled": false');
    const retryBtns = collectElements(
      refusedTree,
      (el) => el.type === "Pressable" && el.props?.accessibilityRole === "button" && textContent(el) === "Try again",
    );
    expect(retryBtns.length).toBeGreaterThanOrEqual(1);

    // 2) Successful update -> refreshes diagnostics, invalidates overview query, and shows backup + restart notice.
    mockDisableUsageGuardFn.mockResolvedValueOnce({
      status: "updated",
      configPath: "/home/u/.paseo/config.json",
      backupPath: "/home/u/.paseo/config.json.paseo-mux-backup-2026-12-13T07-00-00-000Z",
      created: false,
      restartRequired: true,
      guard: { configPath: "/home/u/.paseo/config.json", usageEnabled: false, safe: true, warning: null },
    });
    mockRpcFn.mockResolvedValueOnce(
      sampleDiagnostics({
        paseoUsageGuard: {
          configPath: "~/.paseo/config.json",
          usageEnabled: false,
          safe: true,
          warning: null,
        },
      }),
    );
    await (retryBtns[0]!.props!.onPress as () => Promise<void>)();
    await Promise.resolve();
    expect(mockDisableUsageGuardFn).toHaveBeenCalledTimes(2);
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ["mux", "overview"] });
    expect(mockRpcFn).toHaveBeenCalledTimes(2);

    const fixedTree = await renderSettings();
    const fixedText = textContent(fixedTree);
    expect(fixedText).toContain("Restart the Paseo daemon");
    expect(fixedText).toContain("config.json.paseo-mux-backup-");
    expect(fixedText).toContain("Safe");
  });

  it("renders hookStatusComparison row inside Health Check CONFIGURATION when present", async () => {
    mockRpcFn.mockResolvedValueOnce(
      sampleDiagnostics({
        hookStatusComparison: {
          totalObservations: 215,
          comparedSamples: 200,
          agreementRateBps: 9850,
          agreementRatePct: 98,
          agreements: 197,
          noData: 10,
          transientSkew: 2,
          knownDivergences: { postApprovalRunning: 3 },
          disagreements: {
            total: 3,
            hookBlockedScreenIdle: 1,
            hookWorkingScreenIdle: 2,
            hookWorkingScreenBlocked: 0,
            hookIdleScreenWorking: 0,
            hookIdleScreenBlocked: 0,
            other: 0,
          },
        },
      }),
    );
    const initialTree = await renderSettings();
    const runAction = collectElements(initialTree, (el) => el.type === "SettingsAction" && el.props?.label === "Health check")[0]!;
    await (runAction.props!.onPress as () => Promise<void>)();

    const checkedTree = await renderSettings();
    const diag = collectElements(checkedTree, (el) => el.type === "SettingsSection" && el.props?.title === "Diagnostics")[0]!;
    const txt = textContent(diag);
    expect(txt).toContain("Hook status comparison");
    expect(txt).toContain("98.5% match");
    expect(txt).toContain("200 compared (197 agreed, 3 disagreed)");
    expect(txt).toContain("hookBlockedScreenIdle=1, hookWorkingScreenIdle=2");
  });
});

describe("MuxSettings Approvals hookApprovalWaitSeconds", () => {
  it("validates hookApprovalWaitSeconds in muxSettings.schema with default 30, accepting 0 and 5..120 and rejecting invalid values", () => {
    expect(DEFAULT_HOOK_APPROVAL_WAIT_SECONDS).toBe(30);
    expect(MIN_HOOK_APPROVAL_WAIT_SECONDS).toBe(5);
    expect(MAX_HOOK_APPROVAL_WAIT_SECONDS).toBe(120);

    expect(muxSettings.schema.parse({}).hookApprovalWaitSeconds).toBe(30);
    for (const valid of [0, 5, 30, 120]) {
      expect(isValidHookApprovalWaitSeconds(valid)).toBe(true);
      expect(muxSettings.schema.parse({ hookApprovalWaitSeconds: valid }).hookApprovalWaitSeconds).toBe(valid);
    }

    for (const invalid of [-1, 1, 4, 121, 30.5, Number.NaN, Number.POSITIVE_INFINITY, "30", null, true]) {
      if (typeof invalid === "number") {
        expect(isValidHookApprovalWaitSeconds(invalid)).toBe(false);
      }
      const res = muxSettings.schema.safeParse({ hookApprovalWaitSeconds: invalid });
      expect(res.success, `expected ${String(invalid)} to fail`).toBe(false);
      if (!res.success && typeof invalid === "number" && Number.isFinite(invalid)) {
        expect(res.error.issues[0]?.message).toBe("Must be 0 (disabled) or between 5 and 120 seconds");
      }
    }
  });

  it("parseHookApprovalWaitInput strictly accepts 0 and integers 5..120 and rejects malformed or out-of-range strings", async () => {
    // Computed specifier: keep react-native ambient types out of server tsconfig.json.
    const modPath = "../client/settings-hook-approval.js";
    const { parseHookApprovalWaitInput } = (await import(modPath)) as {
      parseHookApprovalWaitInput: (raw: string) => { ok: true; value: number } | { ok: false; error: string };
    };

    expect(parseHookApprovalWaitInput("0")).toEqual({ ok: true, value: 0 });
    expect(parseHookApprovalWaitInput("5")).toEqual({ ok: true, value: 5 });
    expect(parseHookApprovalWaitInput(" 30 ")).toEqual({ ok: true, value: 30 });
    expect(parseHookApprovalWaitInput("120")).toEqual({ ok: true, value: 120 });

    for (const bad of ["", "   ", "4", "121", "-1", "30.5", "30s", "abc"]) {
      const result = parseHookApprovalWaitInput(bad);
      expect(result.ok, `expected ${JSON.stringify(bad)} to be rejected`).toBe(false);
      if (!result.ok) {
        expect(result.error).toBe("Enter 0 to disable, or a whole number between 5 and 120 seconds.");
      }
    }
  });

  it("renders Approvals section, saves valid updates (60, 0), rejects invalid inputs with alert, and syncs external reloads cleanly", async () => {
    const save = mockSettingsState.save as ReturnType<typeof vi.fn>;
    mockSettingsState.revision = "rev-1";
    const expectedPalette = derivePalette(LOW_CONTRAST_DARK);

    // 1) Initial render: default 30, Save hidden, no validation alert.
    const initialTree = await renderSettings();
    const section1 = collectElements(initialTree, (el) => el.type === "SettingsSection" && el.props?.title === "Approvals")[0]!;
    expect(section1).toBeDefined();
    const input1 = collectElements(
      section1,
      (el) => el.type === "SettingsInput" && el.props?.label === "Hook approval wait (seconds)",
    )[0]!;
    expect(input1).toBeDefined();
    expect(input1.props?.initialValue).toBe("30");
    expect(input1.props?.placeholder).toBe("30");
    expect(input1.props?.hint).toBe(
      "How long Claude Code's synchronous PermissionRequest hook waits for a Paseo decision before falling back to the terminal dialog (0 disables hook decisions; otherwise 5–120 seconds, default 30; subagent prompts cap at 10 s).",
    );
    expect(collectElements(section1, (el) => el.type === "SettingsAction" && el.props?.label === "Save hook wait")).toEqual([]);
    expect(collectElements(section1, (el) => el.type === "Text" && el.props?.accessibilityRole === "alert")).toEqual([]);

    // 2) Invalid inputs ("3", "200") disable Save and render a danger alert; clicking onPress does not save.
    for (const invalidText of ["3", "200"]) {
      (input1.props!.onChangeText as (v: string) => void)(invalidText);
      const invalidTree = await renderSettings();
      const invalidSection = collectElements(invalidTree, (el) => el.type === "SettingsSection" && el.props?.title === "Approvals")[0]!;
      const saveAction = collectElements(invalidSection, (el) => el.type === "SettingsAction" && el.props?.label === "Save hook wait")[0]!;
      expect(saveAction).toBeDefined();
      expect(saveAction.props?.disabled).toBe(true);
      expect(saveAction.props?.hint).toBe("Enter 0 to disable, or a whole number between 5 and 120 seconds.");
      const alert = collectElements(invalidSection, (el) => el.type === "Text" && el.props?.accessibilityRole === "alert")[0]!;
      expect(alert).toBeDefined();
      expect(textContent(alert)).toBe("Enter 0 to disable, or a whole number between 5 and 120 seconds.");
      expect(alert.props?.style).toEqual({ color: expectedPalette.statusDanger });
      await (saveAction.props!.onPress as () => Promise<void>)();
      expect(save).not.toHaveBeenCalled();
    }

    // Empty input disables Save without showing an alert.
    (input1.props!.onChangeText as (v: string) => void)("");
    const emptyTree = await renderSettings();
    const emptySection = collectElements(emptyTree, (el) => el.type === "SettingsSection" && el.props?.title === "Approvals")[0]!;
    expect(collectElements(emptySection, (el) => el.type === "Text" && el.props?.accessibilityRole === "alert")).toEqual([]);
    const emptySaveAction = collectElements(emptySection, (el) => el.type === "SettingsAction" && el.props?.label === "Save hook wait")[0]!;
    expect(emptySaveAction.props?.disabled).toBe(true);

    // 3) Valid update to 60 enables Save, saves with revision, invalidates overview, and hides Save.
    const emptyInput = collectElements(
      emptySection,
      (el) => el.type === "SettingsInput" && el.props?.label === "Hook approval wait (seconds)",
    )[0]!;
    (emptyInput.props!.onChangeText as (v: string) => void)(" 60 ");

    const valid60Tree = await renderSettings();
    const section60 = collectElements(valid60Tree, (el) => el.type === "SettingsSection" && el.props?.title === "Approvals")[0]!;
    const save60Action = collectElements(section60, (el) => el.type === "SettingsAction" && el.props?.label === "Save hook wait")[0]!;
    expect(save60Action.props?.disabled).toBe(false);
    expect(save60Action.props?.hint).toBe("Wait up to 60s before falling back to the terminal dialog.");
    expect(collectElements(section60, (el) => el.type === "Text" && el.props?.accessibilityRole === "alert")).toEqual([]);

    save.mockImplementationOnce(async (nextValues: Record<string, unknown>) => {
      mockSettingsState.revision = "rev-2";
      mockSettingsState.values = nextValues;
      return true;
    });
    await (save60Action.props!.onPress as () => Promise<void>)();
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ hookApprovalWaitSeconds: 60 }), "rev-1");
    expect(mockInvalidateQueries).toHaveBeenCalledTimes(1);
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ["mux", "overview"] });

    const afterSave60Tree = await renderSettings();
    const afterSave60Section = collectElements(afterSave60Tree, (el) => el.type === "SettingsSection" && el.props?.title === "Approvals")[0]!;
    expect(collectElements(afterSave60Section, (el) => el.type === "SettingsAction" && el.props?.label === "Save hook wait")).toEqual([]);
    const normalizedInput = collectElements(
      afterSave60Section,
      (el) => el.type === "SettingsInput" && el.props?.label === "Hook approval wait (seconds)",
    )[0]!;
    expect(normalizedInput.props?.initialValue).toBe("60");
    expect(normalizedInput.key).toBe("hook-approval-wait:1");

    // 4) Valid update to 0 shows disable hint and saves 0.
    (normalizedInput.props!.onChangeText as (v: string) => void)("0");
    const valid0Tree = await renderSettings();
    const section0 = collectElements(valid0Tree, (el) => el.type === "SettingsSection" && el.props?.title === "Approvals")[0]!;
    const save0Action = collectElements(section0, (el) => el.type === "SettingsAction" && el.props?.label === "Save hook wait")[0]!;
    expect(save0Action.props?.disabled).toBe(false);
    expect(save0Action.props?.hint).toBe("Disable synchronous hook approvals (use terminal screen fallback only).");

    save.mockImplementationOnce(async (nextValues: Record<string, unknown>) => {
      mockSettingsState.revision = "rev-3";
      mockSettingsState.values = nextValues;
      return true;
    });
    await (save0Action.props!.onPress as () => Promise<void>)();
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ hookApprovalWaitSeconds: 0 }), "rev-2");

    // 5) External reload updates an unedited draft cleanly (bumping syncKey), without clobbering active typing.
    const synced0Tree = await renderSettings();
    const synced0Input = collectElements(
      synced0Tree,
      (el) => el.type === "SettingsInput" && el.props?.label === "Hook approval wait (seconds)",
    )[0]!;
    expect(synced0Input.props?.initialValue).toBe("0");

    mockSettingsState.revision = "rev-4";
    mockSettingsState.values = {
      ...(mockSettingsState.values as Record<string, unknown>),
      hookApprovalWaitSeconds: 45,
    };
    const externalSyncedTree = await renderSettings();
    const externalSyncedInput = collectElements(
      externalSyncedTree,
      (el) => el.type === "SettingsInput" && el.props?.label === "Hook approval wait (seconds)",
    )[0]!;
    expect(externalSyncedInput.props?.initialValue).toBe("45");
    expect(externalSyncedInput.key).toBe("hook-approval-wait:2");

    // Active typing is preserved across an external prop change.
    (externalSyncedInput.props!.onChangeText as (v: string) => void)("90");
    await renderSettings();
    mockSettingsState.revision = "rev-5";
    mockSettingsState.values = {
      ...(mockSettingsState.values as Record<string, unknown>),
      hookApprovalWaitSeconds: 15,
    };
    const typingPreservedTree = await renderSettings();
    const typingPreservedInput = collectElements(
      typingPreservedTree,
      (el) => el.type === "SettingsInput" && el.props?.label === "Hook approval wait (seconds)",
    )[0]!;
    expect(typingPreservedInput.props?.initialValue).toBe("90");
    expect(typingPreservedInput.key).toBe("hook-approval-wait:2");
  });
});
