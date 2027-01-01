import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LaunchAgentOption } from "../client/helpers.js";
import { loadLaunchCatalog, matchesModelFilter, pickModel, resolveLaunchPicks, selectableModels } from "../client/launch-config.js";

interface EffectSlot {
  deps: readonly unknown[] | undefined;
  cleanup?: () => void;
  effect: () => unknown;
}

interface HookInstance {
  stateSlots: unknown[];
  refSlots: Array<{ current: unknown }>;
  effectSlots: EffectSlot[];
  unmounted: boolean;
}

function createHookInstance(): HookInstance {
  return { stateSlots: [], refSlots: [], effectSlots: [], unmounted: false };
}

function unmountHookInstance(inst: HookInstance | null): void {
  if (!inst || inst.unmounted) return;
  inst.unmounted = true;
  for (const entry of inst.effectSlots) entry.cleanup?.();
  inst.effectSlots = [];
}

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

let activeInstance: HookInstance = createHookInstance();
let stateCursor = 0;
let refCursor = 0;
let effectCursor = 0;
let pendingEffects: number[] = [];

function resetHooks(): void {
  unmountHookInstance(activeInstance);
  activeInstance = createHookInstance();
  stateCursor = 0;
  refCursor = 0;
  effectCursor = 0;
  pendingEffects = [];
}

const mockToast = { show: vi.fn(), error: vi.fn() };
let capturedMutations: Array<Record<string, unknown>> = [];
let mockCreateAgent: ReturnType<typeof vi.fn<(input: unknown) => Promise<{ id: string }>>>;
let mockOpenWorkspace: ReturnType<typeof vi.fn<(cwd: string) => Promise<unknown>>>;
let mockListModels: ReturnType<typeof vi.fn<(provider: string, opts?: { cwd?: string }) => Promise<Record<string, unknown>>>>;
let mockListModes: ReturnType<typeof vi.fn<(provider: string, opts?: { cwd?: string }) => Promise<Record<string, unknown>>>>;
let mockSnapshot: ReturnType<typeof vi.fn<(opts?: { cwd?: string }) => Promise<Record<string, unknown>>>>;
let mockProvidersEnabled = true;

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useState: <T,>(init: T | (() => T)) => {
      const inst = activeInstance;
      const idx = stateCursor++;
      if (!(idx in inst.stateSlots)) {
        inst.stateSlots[idx] = typeof init === "function" ? (init as () => T)() : init;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        inst.stateSlots[idx] = typeof next === "function" ? (next as (prev: T) => T)(inst.stateSlots[idx] as T) : next;
      };
      return [inst.stateSlots[idx] as T, setState] as const;
    },
    useRef: <T,>(init: T) => {
      const inst = activeInstance;
      const idx = refCursor++;
      if (!(idx in inst.refSlots)) {
        inst.refSlots[idx] = { current: init };
      }
      return inst.refSlots[idx] as { current: T };
    },
    useEffect: (effect: () => unknown, deps?: readonly unknown[]) => {
      const inst = activeInstance;
      const idx = effectCursor++;
      const prev = inst.effectSlots[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        inst.effectSlots[idx] = { deps, cleanup: prev?.cleanup, effect };
        pendingEffects.push(idx);
      }
    },
    useMemo: <T,>(fn: () => T) => fn(),
    useCallback: <T,>(fn: T) => fn,
  };
});

vi.mock("react-native", () => ({
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  Text: "Text",
  View: "View",
}));

vi.mock("@getpaseo/plugin/client", () => ({
  usePaseo: () => ({
    workspaces: {
      open: (cwd: string) => mockOpenWorkspace(cwd),
    },
    ...(mockProvidersEnabled
      ? {
          providers: {
            listModels: (provider: string, opts?: { cwd?: string }) => mockListModels(provider, opts),
            listModes: (provider: string, opts?: { cwd?: string }) => mockListModes(provider, opts),
            snapshot: (opts?: { cwd?: string }) => mockSnapshot(opts),
          },
        }
      : {}),
  }),
  useRpc: () => vi.fn(async () => ({})),
}));

const ModalContent = ({ children }: { children?: unknown }) => children;
const Modal = Object.assign(({ children }: { children?: unknown }) => children, { Content: ModalContent });
const TextInput = () => null;

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
  Modal,
  ScrollView: "SheetScrollView",
  TextInput,
  useToast: () => mockToast,
}));

vi.mock("@tanstack/react-query", () => ({
  useMutation: (options: Record<string, unknown>) => {
    capturedMutations.push(options);
    return { isPending: false, error: null, mutate: vi.fn() };
  },
  useIsMutating: () => 0,
}));

const FolderField = () => null;
vi.mock("../client/folder-field.js", () => ({ FolderField }));

vi.mock("../client/ui/hooks.js", () => ({
  useResolveHome: () => vi.fn(async (path: string) => path),
}));

const Button = () => null;
const Chip = () => null;
const ErrorText = () => null;
const SheetSection = () => null;

vi.mock("../client/ui/primitives.js", () => ({ Button, Chip, ErrorText, SheetSection }));

interface ElementNode {
  type: unknown;
  props?: Record<string, unknown>;
}

function expandSheet(node: unknown): unknown {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(expandSheet);
  const el = node as ElementNode;
  if (!("type" in el)) return node;
  if (
    el.type === Button ||
    el.type === Chip ||
    el.type === ErrorText ||
    el.type === FolderField ||
    el.type === TextInput
  ) {
    return el;
  }
  if (el.type === SheetSection) {
    return el.props && "children" in el.props
      ? { ...el, props: { ...el.props, children: expandSheet(el.props.children) } }
      : el;
  }
  if (typeof el.type === "function") {
    return expandSheet((el.type as (props: Record<string, unknown>) => unknown)(el.props ?? {}));
  }
  if (el.props && "children" in el.props) {
    return { ...el, props: { ...el.props, children: expandSheet(el.props.children) } };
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

const theme = {
  colors: {
    surface0: "#111111",
    surface1: "#1a1a1a",
    surface2: "#222222",
    border: "#333333",
    foreground: "#fff",
    foregroundMuted: "#999",
    accent: "#09f",
    accentForeground: "#fff",
    statusWarning: "#fa0",
    statusDanger: "#f33",
    statusSuccess: "#0c6",
  },
};

const styles = new Proxy({}, { get: () => ({}) });

const defaultWorkspaces = [
  { id: "hc:ws:1", number: 1, label: "paseo-mux", cwd: "/repo/paseo-mux", remoteMachines: [] as readonly string[] },
];

const defaultLaunchAgents: readonly LaunchAgentOption[] = [
  { id: "agy", provider: "mux-agy", label: "Antigravity" },
  { id: "pi", provider: "mux-pi", label: "Pi" },
];

const agyModelsPayload = [
  {
    id: "gemini-4-neon",
    label: "Gemini 4 Neon",
    isDefault: true,
    thinkingOptions: [
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
      { id: "xhigh", label: "Extra" },
    ],
    defaultThinkingOptionId: "high",
  },
  {
    id: "gemini-pro-orchestrator",
    label: "Orchestrator (Carbon)",
    description: "No configurable effort",
    thinkingOptions: [],
  },
  {
    id: "claude-opus-5-5",
    label: "Claude Opus 5.5",
    thinkingOptions: [
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
    ],
    defaultThinkingOptionId: "medium",
  },
];

const agyModesPayload = [
  { id: "plan", label: "Plan Mode", description: "Research and plan with approval required." },
  { id: "accept-edits", label: "Accept File Edits", description: "Auto-approve file edits." },
  { id: "auto", label: "Auto mode", description: "Auto-approve file edits and safe commands." },
  { id: "full-access", label: "Full Access", description: "Auto-approve all tool requests.", isUnattended: true },
];

async function loadNewSheetModule() {
  const modPath = "../client/ui/new-sheet.js";
  return (await import(modPath)) as { NewSheet: (props: Record<string, unknown>) => unknown };
}

async function renderSheet(overrides: {
  instance?: HookInstance;
  workspaces?: typeof defaultWorkspaces;
  initialWorkspaceId?: string | null;
  launchAgents?: readonly LaunchAgentOption[];
} = {}) {
  const inst = overrides.instance ?? activeInstance;
  activeInstance = inst;
  stateCursor = 0;
  refCursor = 0;
  effectCursor = 0;
  pendingEffects = [];
  capturedMutations = [];
  const { NewSheet } = await loadNewSheetModule();
  const tree = expandSheet(
    NewSheet({
      open: true,
      initialWorkspaceId: overrides.initialWorkspaceId !== undefined ? overrides.initialWorkspaceId : "hc:ws:1",
      workspaces: overrides.workspaces ?? defaultWorkspaces,
      launchAgents: overrides.launchAgents ?? defaultLaunchAgents,
      onClose: vi.fn(),
      theme,
      styles,
      navigation: { openAgent: vi.fn(), openWorkspace: vi.fn() },
      onChanged: vi.fn(),
    }),
  );
  for (const idx of pendingEffects) {
    const slot = inst.effectSlots[idx]!;
    slot.cleanup?.();
    const cleanup = slot.effect();
    slot.cleanup = typeof cleanup === "function" ? (cleanup as () => void) : undefined;
  }
  pendingEffects = [];
  const mutationOptions = capturedMutations.at(-1)!;
  return { tree, mutationFn: mutationOptions.mutationFn as () => Promise<unknown>, instance: inst };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  resetHooks();
  vi.clearAllMocks();
  mockProvidersEnabled = true;
  mockCreateAgent = vi.fn(async () => ({ id: "chat-new-1" }));
  mockOpenWorkspace = vi.fn(async () => ({
    id: "paseo-ws-1",
    agents: { create: (input: unknown) => mockCreateAgent(input) },
    terminals: { create: vi.fn(), list: vi.fn(async () => ({ entries: [] })) },
  }));
  mockListModels = vi.fn(async (provider: string) => {
    if (provider === "mux-agy") return { models: agyModelsPayload };
    if (provider === "mux-pi") {
      return {
        models: [
          {
            id: "anthropic/claude-sonnet-4-6",
            label: "Claude Sonnet 4.6",
            description: "anthropic",
            isDefault: true,
            thinkingOptions: [
              { id: "off", label: "Off" },
              { id: "low", label: "Low" },
              { id: "high", label: "High" },
            ],
            defaultThinkingOptionId: "high",
          },
        ],
      };
    }
    return { models: [] };
  });
  mockListModes = vi.fn(async (provider: string) => ({ modes: provider === "mux-agy" ? agyModesPayload : [] }));
  mockSnapshot = vi.fn(async () => ({ entries: [] }));
});

type Rendered = Awaited<ReturnType<typeof renderSheet>>;

const chip = (sheet: Rendered, label: string) =>
  collectElements(sheet.tree, (el) => el.type === Chip && el.props?.label === label);
const pressable = (sheet: Rendered, label: string) =>
  collectElements(sheet.tree, (el) => el.type === "Pressable" && el.props?.accessibilityLabel === label);
const optionRows = (sheet: Rendered, name: string) =>
  collectElements(sheet.tree, (el) => el.type === "Pressable" && String(el.props?.accessibilityLabel ?? "").startsWith(`${name}, `));
const sectionLabels = (sheet: Rendered) =>
  collectElements(sheet.tree, (el) => el.type === SheetSection).map((el) => el.props?.label);
const texts = (sheet: Rendered) =>
  collectElements(sheet.tree, (el) => el.type === "Text").map((el) => String(el.props?.children ?? ""));

/** Press the only element found and render again, letting a started catalog load finish. */
async function press(inst: HookInstance, found: ElementNode[]): Promise<Rendered> {
  expect(found).toHaveLength(1);
  (found[0]!.props!.onPress as () => void)();
  await renderSheet({ instance: inst });
  await flushMicrotasks();
  return renderSheet({ instance: inst });
}

async function launchedConfig(sheet: Rendered): Promise<Record<string, unknown>> {
  await sheet.mutationFn();
  return (mockCreateAgent.mock.calls.at(-1)![0] as { config: Record<string, unknown> }).config;
}

describe("new-sheet launch config helpers", () => {
  it("loads only the asked provider and never warms up the others through snapshot", async () => {
    const providers = {
      listModels: vi.fn(async () => ({
        models: [{ id: "native-default", label: "Configured default" }, { id: "hidden", isSelectable: false }, ...agyModelsPayload],
      })),
      listModes: vi.fn(async () => ({ modes: agyModesPayload })),
      snapshot: vi.fn(),
    };
    const catalog = await loadLaunchCatalog({ providers } as never, "mux-agy", "/repo");
    expect(selectableModels(catalog).map((m) => m.id)).toEqual(["gemini-4-neon", "gemini-pro-orchestrator", "claude-opus-5-5"]);
    expect(catalog.modes.map((m) => m.id)).toEqual(["plan", "accept-edits", "auto", "full-access"]);
    expect(providers.listModels).toHaveBeenCalledExactlyOnceWith("mux-agy", { cwd: "/repo" });
    expect(providers.listModes).toHaveBeenCalledExactlyOnceWith("mux-agy", { cwd: "/repo" });
    expect(providers.snapshot).not.toHaveBeenCalled();
  });

  it("keeps what loaded when one of the two lists fails, and throws when both fail", async () => {
    const fail = vi.fn(async () => { throw new Error("daemon busy"); });
    const models = vi.fn(async () => ({ models: agyModelsPayload }));
    const partial = await loadLaunchCatalog({ providers: { listModels: models, listModes: fail } } as never, "mux-agy");
    expect(partial.models).toHaveLength(3);
    expect(partial.modes).toEqual([]);
    await expect(loadLaunchCatalog({ providers: { listModels: fail, listModes: fail } } as never, "mux-agy")).rejects.toThrow("daemon busy");
  });

  it("resolves nothing that was not picked and drops a thinking level the new model does not offer", () => {
    const catalog = {
      models: [
        { id: "native-default", label: "Configured default", thinkingOptions: [{ id: "low", label: "Low" }] },
        ...agyModelsPayload,
      ],
      modes: agyModesPayload,
    };
    const untouched = resolveLaunchPicks(catalog, {});
    expect(untouched).toMatchObject({ model: null, thinking: null, mode: null });
    // Without a model, only the levels of the agent's own default entry are offered.
    expect(untouched.thinkingOptions.map((o) => o.id)).toEqual(["low"]);

    expect(pickModel(catalog, { model: "gemini-4-neon", thinkingOptionId: "xhigh", modeId: "plan" }, "claude-opus-5-5"))
      .toEqual({ model: "claude-opus-5-5", modeId: "plan" });
    expect(pickModel(catalog, { thinkingOptionId: "low" }, "claude-opus-5-5")).toEqual({ model: "claude-opus-5-5", thinkingOptionId: "low" });
    expect(pickModel(catalog, { model: "claude-opus-5-5", thinkingOptionId: "medium" }, null)).toEqual({});

    expect(matchesModelFilter(catalog.models[2]!, "carbon")).toBe(true);
    expect(matchesModelFilter(catalog.models[2]!, "neon")).toBe(false);
  });
});

describe("NewSheet agent options", () => {
  it("loads nothing and sends no model, thinking, or mode when the user picks nothing", async () => {
    const inst = createHookInstance();
    await renderSheet({ instance: inst });
    await flushMicrotasks();
    const sheet = await renderSheet({ instance: inst });
    expect(mockListModels).not.toHaveBeenCalled();
    expect(mockListModes).not.toHaveBeenCalled();
    expect(mockSnapshot).not.toHaveBeenCalled();
    expect(pressable(sheet, "Model and mode, Default")).toHaveLength(1);

    const closed = await launchedConfig(sheet);
    // Opening the options is not a pick either, even though the catalog names defaults.
    const opened = await press(inst, pressable(sheet, "Model and mode, Default"));
    expect(sectionLabels(opened)).toEqual(expect.arrayContaining(["Model", "Mode"]));
    for (const config of [closed, await launchedConfig(opened)]) {
      expect(config.provider).toBe("mux-agy/native-default");
      expect(config).not.toHaveProperty("thinkingOptionId");
      expect(config).not.toHaveProperty("modeId");
    }
    expect(mockSnapshot).not.toHaveBeenCalled();
  });

  it("sends exactly the picked model, thinking level, and mode, and lets the user undo each pick", async () => {
    const inst = createHookInstance();
    let sheet = await press(inst, pressable(await renderSheet({ instance: inst }), "Model and mode, Default"));
    sheet = await press(inst, pressable(sheet, "Model, Configured default"));
    sheet = await press(inst, pressable(sheet, "Claude Opus 5.5"));
    expect(await launchedConfig(sheet)).toMatchObject({ provider: "mux-agy/claude-opus-5-5" });
    expect(await launchedConfig(sheet)).not.toHaveProperty("thinkingOptionId");

    expect(chip(sheet, "Extra")).toHaveLength(0);
    sheet = await press(inst, chip(sheet, "Low"));
    sheet = await press(inst, chip(sheet, "Accept File Edits"));
    expect(pressable(sheet, "Model and mode, Claude Opus 5.5 · Low · Accept File Edits")).toHaveLength(1);
    expect(await launchedConfig(sheet)).toMatchObject({
      provider: "mux-agy/claude-opus-5-5", thinkingOptionId: "low", modeId: "accept-edits",
    });

    // A model without thinking levels hides the section and drops the level.
    sheet = await press(inst, pressable(sheet, "Model, Claude Opus 5.5"));
    sheet = await press(inst, pressable(sheet, "Orchestrator (Carbon), No configurable effort"));
    expect(sectionLabels(sheet)).not.toContain("Thinking");
    expect(await launchedConfig(sheet)).not.toHaveProperty("thinkingOptionId");

    sheet = await press(inst, pressable(sheet, "Model, Orchestrator (Carbon)"));
    sheet = await press(inst, pressable(sheet, "Configured default"));
    sheet = await press(inst, chip(sheet, "Configured default"));
    const undone = await launchedConfig(sheet);
    expect(undone.provider).toBe("mux-agy/native-default");
    expect(undone).not.toHaveProperty("modeId");
  });

  it("never sends a pick for another workspace or agent, and restores it on the way back", async () => {
    const workspaces = [...defaultWorkspaces, { id: "hc:ws:2", number: 2, label: "other", cwd: "/repo/other", remoteMachines: [] }];
    const inst = createHookInstance();
    const render = async () => {
      await renderSheet({ instance: inst, workspaces });
      await flushMicrotasks();
      return renderSheet({ instance: inst, workspaces });
    };
    const tap = async (found: ElementNode[]) => {
      expect(found).toHaveLength(1);
      (found[0]!.props!.onPress as () => void)();
      return render();
    };
    const workspaceRow = (sheet: Rendered, name: string) =>
      collectElements(sheet.tree, (el) => el.type === "Pressable" && el.props?.accessibilityRole === "radio" && String(el.props?.accessibilityLabel).includes(name));

    let sheet = await tap(pressable(await render(), "Model and mode, Default"));
    sheet = await tap(chip(sheet, "Full Access"));
    expect(texts(sheet).filter((text) => text === "Auto-approve all tool requests.")).toHaveLength(1);
    expect(await launchedConfig(sheet)).toMatchObject({ modeId: "full-access" });
    // Closing the row keeps the warning: Start still launches in that mode.
    sheet = await tap(pressable(sheet, "Model and mode, Full Access"));
    expect(chip(sheet, "Full Access")).toHaveLength(0);
    expect(texts(sheet).filter((text) => text === "Auto-approve all tool requests.")).toHaveLength(1);
    sheet = await tap(pressable(sheet, "Model and mode, Full Access"));

    sheet = await tap(workspaceRow(sheet, "other"));
    expect(pressable(sheet, "Model and mode, Default")).toHaveLength(1);
    expect(await launchedConfig(sheet)).not.toHaveProperty("modeId");
    expect(mockListModels).toHaveBeenCalledTimes(1);

    sheet = await tap(chip(sheet, "Pi"));
    expect(await launchedConfig(sheet)).toMatchObject({ provider: "mux-pi/native-default" });
    expect(await launchedConfig(sheet)).not.toHaveProperty("modeId");
    expect(mockListModels).toHaveBeenCalledTimes(1);

    sheet = await tap(chip(sheet, "Terminal"));
    expect(optionRows(sheet, "Model and mode")).toHaveLength(0);

    sheet = await tap(chip(sheet, "Antigravity"));
    sheet = await tap(workspaceRow(sheet, "paseo-mux"));
    expect(pressable(sheet, "Model and mode, Full Access")).toHaveLength(1);
    expect(await launchedConfig(sheet)).toMatchObject({ modeId: "full-access" });
    expect(mockListModels).toHaveBeenCalledTimes(1);
  });

  it("ignores a late catalog of the previous agent, and still launches after a failed load", async () => {
    let resolveAgy!: (value: Record<string, unknown>) => void;
    mockListModels = vi.fn((provider: string) =>
      provider === "mux-agy"
        ? new Promise<Record<string, unknown>>((resolve) => { resolveAgy = resolve; })
        : Promise.reject(new Error("daemon busy")));
    mockListModes = vi.fn(async () => { throw new Error("daemon busy"); });

    const inst = createHookInstance();
    let sheet = await press(inst, pressable(await renderSheet({ instance: inst }), "Model and mode, Default"));
    expect(texts(sheet)).toContain("Loading options…");
    sheet = await press(inst, chip(sheet, "Pi"));
    sheet = await press(inst, pressable(sheet, "Model and mode, Default"));
    resolveAgy({ models: agyModelsPayload });
    await flushMicrotasks();
    sheet = await renderSheet({ instance: inst });
    expect(texts(sheet)).toContain("Could not load the options. The agent starts with its configured defaults.");
    expect(sectionLabels(sheet)).not.toContain("Model");
    expect(await launchedConfig(sheet)).toMatchObject({ provider: "mux-pi/native-default" });
  });

  it("hides the options when Paseo has no catalog API", async () => {
    mockProvidersEnabled = false;
    const sheet = await renderSheet();
    expect(optionRows(sheet, "Model and mode")).toHaveLength(0);
    expect(await launchedConfig(sheet)).toMatchObject({ provider: "mux-agy/native-default" });
  });

  it("filters a long model list", async () => {
    mockListModels = vi.fn(async () => ({
      models: Array.from({ length: 8 }, (_, idx) => ({
        id: `provider/model-${idx + 1}`,
        label: idx === 5 ? "Special Target Model" : `Model ${idx + 1}`,
        description: `vendor-${idx + 1}`,
      })),
    }));
    const inst = createHookInstance();
    let sheet = await press(inst, pressable(await renderSheet({ instance: inst }), "Model and mode, Default"));
    sheet = await press(inst, pressable(sheet, "Model, Configured default"));
    const input = collectElements(sheet.tree, (el) => el.type === TextInput && el.props?.accessibilityLabel === "Filter models")[0]!;
    (input.props!.onChangeText as (v: string) => void)("special");
    sheet = await renderSheet({ instance: inst });
    const group = collectElements(sheet.tree, (el) => el.type === "View" && el.props?.accessibilityRole === "radiogroup" && el.props?.accessibilityLabel === "Model");
    const rows = collectElements(group[0], (el) => el.type === "Pressable");
    expect(rows.map((r) => r.props?.accessibilityLabel)).toEqual(["Special Target Model, vendor-6"]);
  });
});
