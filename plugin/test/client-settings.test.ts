import { beforeEach, describe, expect, it, vi } from "vitest";
import { contrastRatio, derivePalette, type ThemeColors } from "../client/ui/theme-colors.js";

let stateSlots: unknown[] = [];
let stateCursor = 0;

function resetHooks(): void {
  stateSlots = [];
  stateCursor = 0;
}

let mockSettingsState: Record<string, unknown>;
let mockCompanionQuery: { data?: Record<string, unknown>; error?: unknown };
let mockInstallState: { isPending: boolean; error?: unknown; mutate: ReturnType<typeof vi.fn> };
let mockRpcFn: ReturnType<typeof vi.fn<(input: unknown) => Promise<unknown>>>;
let mockCopyText: ReturnType<typeof vi.fn<(text: string) => Promise<void>>>;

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
  };
});

vi.mock("react-native", () => ({
  Platform: {
    OS: "android",
    select: <T,>(spec: { android?: T; default?: T }) => spec.android ?? spec.default,
  },
  Text: "Text",
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: () => mockRpcFn,
  useSettings: () => mockSettingsState,
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  copyText: (text: string) => mockCopyText(text),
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
  useQueryClient: () => ({ invalidateQueries: vi.fn(async () => {}) }),
}));

vi.mock("../client/ui/hooks.js", () => ({
  PI_COMPANION_QUERY_KEY: ["mux", "pi-companion"],
  useInstallCompanion: () => mockInstallState,
}));

interface ElementNode {
  type: unknown;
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

async function renderSettings() {
  stateCursor = 0;
  // Computed specifier: keep react-native ambient types out of server tsconfig.json.
  const modPath = "../client/settings.js";
  const { MuxSettings } = (await import(modPath)) as {
    MuxSettings: (props: Record<string, unknown>) => unknown;
  };
  return renderTree(MuxSettings({ theme: THEME }));
}

beforeEach(() => {
  vi.clearAllMocks();
  resetHooks();
  mockSettingsState = {
    status: "ready",
    revision: 1,
    saving: false,
    saveError: null,
    values: {
      backendMode: "auto",
      herdrCoreSocketPath: "",
      rexBin: "",
      enableClaude: true,
      enableCodex: true,
      enableAgy: true,
      enablePi: true,
    },
    save: vi.fn(async () => true),
    reload: vi.fn(),
    reset: vi.fn(),
  };
  mockCompanionQuery = { data: { state: "current", path: "/home/u/.pi/agent/extensions/paseo-mux-pi-input.ts" } };
  mockInstallState = { isPending: false, error: undefined, mutate: vi.fn() };
  mockRpcFn = vi.fn<(input: unknown) => Promise<unknown>>();
  mockCopyText = vi.fn<(text: string) => Promise<void>>(async () => {});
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
