import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LaunchAgentOption } from "../client/helpers.js";
import {
  loadLaunchCatalog,
  matchesModelFilter,
  resolveLaunchSelection,
  type LaunchCatalog,
  type LaunchModelOption,
} from "../client/launch-config.js";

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
  mockListModes = vi.fn(async () => ({ modes: [] }));
  mockSnapshot = vi.fn(async () => ({
    entries: [
      { provider: "mux-agy", status: "ready", models: agyModelsPayload, modes: agyModesPayload, defaultModeId: "auto" },
      { provider: "mux-pi", status: "ready", modes: [], defaultModeId: null },
    ],
  }));
});

describe("new-sheet launch config helpers", () => {
  it("loads models and modes from listModels + snapshot, preferring real models over cold native-default", async () => {
    const paseo = {
      providers: {
        listModels: vi.fn(async () => ({
          models: [{ id: "native-default", label: "Configured default" }],
        })),
        snapshot: vi.fn(async () => ({
          entries: [
            {
              provider: "mux-agy",
              models: [
                { id: "hidden-model", label: "Hidden", isSelectable: false },
                ...agyModelsPayload,
              ],
              modes: agyModesPayload,
              defaultModeId: "auto",
            },
          ],
        })),
        listModes: vi.fn(),
      },
    };
    const catalog = await loadLaunchCatalog(paseo as never, "mux-agy", "/repo");
    expect(catalog.models.map((m) => m.id)).toEqual(["gemini-4-neon", "gemini-pro-orchestrator", "claude-opus-5-5"]);
    expect(catalog.modes.map((m) => m.id)).toEqual(["plan", "accept-edits", "auto", "full-access"]);
    expect(catalog.defaultModeId).toBe("auto");
    expect(paseo.providers.listModes).not.toHaveBeenCalled();
  });

  it("falls back to listModes when snapshot has no modes without blindly defaulting to modes[0]", async () => {
    const paseo = {
      providers: {
        listModels: vi.fn(async () => ({ models: agyModelsPayload })),
        snapshot: vi.fn(async () => ({ entries: [] })),
        listModes: vi.fn(async () => ({ modes: agyModesPayload })),
      },
    };
    const catalog = await loadLaunchCatalog(paseo as never, "mux-agy");
    expect(catalog.modes.map((m) => m.id)).toEqual(["plan", "accept-edits", "auto", "full-access"]);
    expect(catalog.defaultModeId).toBeNull();
    // Must NOT default to modes[0] ("plan") when defaultModeId is unknown.
    const resolved = resolveLaunchSelection(catalog);
    expect(resolved.activeMode).toBeNull();
    expect(resolveLaunchSelection(catalog, { modeId: "accept-edits" }).activeMode?.id).toBe("accept-edits");
  });

  it("resolves model, thinking, and mode defaults and falls back cleanly when switching models", async () => {
    const catalog: LaunchCatalog = {
      models: agyModelsPayload as readonly LaunchModelOption[],
      modes: agyModesPayload,
      defaultModeId: "auto",
    };

    const initial = resolveLaunchSelection(catalog);
    expect(initial.activeModel?.id).toBe("gemini-4-neon");
    expect(initial.activeThinkingId).toBe("high");
    expect(initial.activeMode?.id).toBe("auto");

    // Switching from xhigh-capable model to claude-opus-5-5 (no xhigh) falls back to its defaultThinkingOptionId ("medium").
    const switched = resolveLaunchSelection(catalog, { model: "claude-opus-5-5", thinkingOptionId: "xhigh" });
    expect(switched.activeModel?.id).toBe("claude-opus-5-5");
    expect(switched.activeThinkingId).toBe("medium");

    // Switching to a non-reasoning model clears thinking.
    const noThinking = resolveLaunchSelection(catalog, { model: "gemini-pro-orchestrator", thinkingOptionId: "high" });
    expect(noThinking.thinkingOptions).toEqual([]);
    expect(noThinking.activeThinkingId).toBeNull();

    expect(matchesModelFilter(catalog.models[1]!, "carbon")).toBe(true);
    expect(matchesModelFilter(catalog.models[1]!, "configurable")).toBe(true);
    expect(matchesModelFilter(catalog.models[1]!, "neon")).toBe(false);
  });
});

describe("NewSheet model, thinking, and mode pickers", () => {
  it("loads provider defaults and passes real model, thinkingOptionId, and modeId on launch instead of native-default", async () => {
    const inst = createHookInstance();
    const first = await renderSheet({ instance: inst });
    expect(mockListModels).toHaveBeenCalledWith("mux-agy", { cwd: "/repo/paseo-mux" });
    const loadingTexts = collectElements(first.tree, (el) => el.type === "Text").map((el) => String(el.props?.children ?? ""));
    expect(loadingTexts).toContain("Loading models…");

    await flushMicrotasks();
    const loaded = await renderSheet({ instance: inst });

    // Trigger displays default model, Thinking chips select High, Mode chips select Auto mode (not Plan Mode).
    const modelTrigger = collectElements(
      loaded.tree,
      (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Model, Gemini 4 Neon",
    );
    expect(modelTrigger).toHaveLength(1);
    const highChip = collectElements(loaded.tree, (el) => el.type === Chip && el.props?.label === "High")[0]!;
    expect(highChip.props?.selected).toBe(true);
    const autoModeChip = collectElements(loaded.tree, (el) => el.type === Chip && el.props?.label === "Auto mode")[0]!;
    expect(autoModeChip.props?.selected).toBe(true);
    const planModeChip = collectElements(loaded.tree, (el) => el.type === Chip && el.props?.label === "Plan Mode")[0]!;
    expect(planModeChip.props?.selected).toBe(false);

    await loaded.mutationFn();
    expect(mockCreateAgent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      title: "paseo-mux",
      config: expect.objectContaining({
        provider: "mux-agy/gemini-4-neon",
        thinkingOptionId: "high",
        modeId: "auto",
        options: { muxWorkspaceId: "hc:ws:1" },
      }),
    }));
  });

  it("lets the user pick a different model, thinking level, and permission mode and hides Thinking for non-reasoning models", async () => {
    const inst = createHookInstance();
    await renderSheet({ instance: inst });
    await flushMicrotasks();
    const loaded = await renderSheet({ instance: inst });

    // Open Model picker, select Claude Opus 5.5 -> Thinking updates to its default (Medium), then pick Low and Accept File Edits.
    const trigger = collectElements(
      loaded.tree,
      (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Model, Gemini 4 Neon",
    )[0]!;
    (trigger.props!.onPress as () => void)();
    const expanded = await renderSheet({ instance: inst });
    const opusRadio = collectElements(
      expanded.tree,
      (el) => el.type === "Pressable" && el.props?.accessibilityRole === "radio" && el.props?.accessibilityLabel === "Claude Opus 5.5",
    )[0]!;
    (opusRadio.props!.onPress as () => void)();

    const afterModel = await renderSheet({ instance: inst });
    expect(collectElements(afterModel.tree, (el) => el.type === Chip && el.props?.label === "Medium")[0]!.props?.selected).toBe(true);
    expect(collectElements(afterModel.tree, (el) => el.type === Chip && el.props?.label === "Extra")).toHaveLength(0);

    (collectElements(afterModel.tree, (el) => el.type === Chip && el.props?.label === "Low")[0]!.props!.onPress as () => void)();
    (collectElements(afterModel.tree, (el) => el.type === Chip && el.props?.label === "Accept File Edits")[0]!.props!.onPress as () => void)();
    const finalRendered = await renderSheet({ instance: inst });
    await finalRendered.mutationFn();
    expect(mockCreateAgent).toHaveBeenLastCalledWith(expect.objectContaining({
      config: expect.objectContaining({
        provider: "mux-agy/claude-opus-5-5",
        thinkingOptionId: "low",
        modeId: "accept-edits",
      }),
    }));

    // Switching to a non-reasoning model hides the Thinking section and omits thinkingOptionId.
    const opusTrigger = collectElements(
      finalRendered.tree,
      (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Model, Claude Opus 5.5",
    )[0]!;
    (opusTrigger.props!.onPress as () => void)();
    const expandedAgain = await renderSheet({ instance: inst });
    const orchRadio = collectElements(
      expandedAgain.tree,
      (el) => el.type === "Pressable" && el.props?.accessibilityRole === "radio" && String(el.props?.accessibilityLabel).startsWith("Orchestrator (Carbon)"),
    )[0]!;
    (orchRadio.props!.onPress as () => void)();
    const noThinkingSheet = await renderSheet({ instance: inst });
    const sections = collectElements(noThinkingSheet.tree, (el) => el.type === SheetSection).map((el) => el.props?.label);
    expect(sections).not.toContain("Thinking");
    await noThinkingSheet.mutationFn();
    const lastCall = mockCreateAgent.mock.calls.at(-1)?.[0] as { config?: Record<string, unknown> };
    expect(lastCall?.config?.provider).toBe("mux-agy/gemini-pro-orchestrator");
    expect(lastCall?.config?.thinkingOptionId).toBeUndefined();
  });

  it("hides Mode for Pi, hides all launch config sections for Terminal, and preserves cached selections on switch-back", async () => {
    const inst = createHookInstance();
    await renderSheet({ instance: inst });
    await flushMicrotasks();
    const agyLoaded = await renderSheet({ instance: inst });
    (collectElements(agyLoaded.tree, (el) => el.type === Chip && el.props?.label === "Extra")[0]!.props!.onPress as () => void)();

    // Switch to Pi: Mode section hidden (Pi has no modes), Model + Thinking shown.
    (collectElements(agyLoaded.tree, (el) => el.type === Chip && el.props?.label === "Pi")[0]!.props!.onPress as () => void)();
    await renderSheet({ instance: inst });
    await flushMicrotasks();
    const piLoaded = await renderSheet({ instance: inst });
    const piSections = collectElements(piLoaded.tree, (el) => el.type === SheetSection).map((el) => el.props?.label);
    expect(piSections).toContain("Model");
    expect(piSections).toContain("Thinking");
    expect(piSections).not.toContain("Mode");

    // Switch to Terminal: Model, Thinking, and Mode sections all hidden.
    (collectElements(piLoaded.tree, (el) => el.type === Chip && el.props?.label === "Terminal")[0]!.props!.onPress as () => void)();
    const terminalSheet = await renderSheet({ instance: inst });
    const termSections = collectElements(terminalSheet.tree, (el) => el.type === SheetSection).map((el) => el.props?.label);
    expect(termSections).not.toContain("Model");
    expect(termSections).not.toContain("Thinking");
    expect(termSections).not.toContain("Mode");

    // Switch back to Antigravity: hits cache (listModels called once for mux-agy) and restores Extra selection.
    (collectElements(terminalSheet.tree, (el) => el.type === Chip && el.props?.label === "Antigravity")[0]!.props!.onPress as () => void)();
    const backToAgy = await renderSheet({ instance: inst });
    expect(mockListModels.mock.calls.filter(([p]) => p === "mux-agy")).toHaveLength(1);
    expect(collectElements(backToAgy.tree, (el) => el.type === Chip && el.props?.label === "Extra")[0]!.props?.selected).toBe(true);
  });

  it("ignores stale catalog responses when switching agents quickly and degrades gracefully on catalog error", async () => {
    let resolveAgy!: (value: Record<string, unknown>) => void;
    mockListModels = vi.fn((provider: string) => {
      if (provider === "mux-agy") {
        return new Promise<Record<string, unknown>>((resolve) => { resolveAgy = resolve; });
      }
      return Promise.reject(new Error("daemon busy"));
    });
    mockSnapshot = vi.fn(async () => { throw new Error("snapshot unavailable"); });

    const inst = createHookInstance();
    const first = await renderSheet({ instance: inst });
    // Switch to Pi before mux-agy resolves.
    (collectElements(first.tree, (el) => el.type === Chip && el.props?.label === "Pi")[0]!.props!.onPress as () => void)();
    await renderSheet({ instance: inst });
    await flushMicrotasks();

    // Now resolve the stale mux-agy request; it must NOT overwrite Pi's state.
    resolveAgy({ models: agyModelsPayload });
    await flushMicrotasks();
    const piAfterStale = await renderSheet({ instance: inst });
    const texts = collectElements(piAfterStale.tree, (el) => el.type === "Text").map((el) => String(el.props?.children ?? ""));
    expect(texts).toContain("Using the agent's configured default model.");

    // Launch still succeeds using native-default fallback when catalog failed.
    await piAfterStale.mutationFn();
    expect(mockCreateAgent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      config: expect.objectContaining({ provider: "mux-pi/native-default" }),
    }));
  });

  it("shows model filter input when a provider has more than 6 models and filters results", async () => {
    const manyModels = Array.from({ length: 8 }, (_, idx) => ({
      id: `provider/model-${idx + 1}`,
      label: idx === 5 ? "Special Target Model" : `Model ${idx + 1}`,
      description: `vendor-${idx + 1}`,
      thinkingOptions: [],
    }));
    mockListModels = vi.fn(async () => ({ models: manyModels }));
    mockSnapshot = vi.fn(async () => ({ entries: [] }));

    const inst = createHookInstance();
    await renderSheet({ instance: inst });
    await flushMicrotasks();
    const loaded = await renderSheet({ instance: inst });
    const trigger = collectElements(
      loaded.tree,
      (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Model, Model 1",
    )[0]!;
    (trigger.props!.onPress as () => void)();
    const expanded = await renderSheet({ instance: inst });
    const filterInput = collectElements(
      expanded.tree,
      (el) => el.type === TextInput && el.props?.accessibilityLabel === "Filter models",
    )[0]!;
    expect(filterInput).toBeDefined();

    (filterInput.props!.onChangeText as (v: string) => void)("special");
    const filtered = await renderSheet({ instance: inst });
    const radios = collectElements(
      filtered.tree,
      (el) => el.type === "Pressable" && el.props?.accessibilityRole === "radio" && String(el.props?.accessibilityLabel).includes("Model"),
    );
    expect(radios.map((r) => r.props?.accessibilityLabel)).toEqual(["Special Target Model, vendor-6"]);
  });
});
