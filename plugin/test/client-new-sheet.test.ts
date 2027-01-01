import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerWorkspaceLayout } from "../client/terminal-focus.js";
import type { LaunchAgentOption } from "../client/helpers.js";
import type { BackendsHealth, LaunchBackendWire } from "../shared/rpc.js";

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
let mockCreateMutation: { isPending: boolean; error: unknown; mutate: ReturnType<typeof vi.fn> };
let capturedMutations: Array<Record<string, unknown>> = [];
let mockIsMutatingImpl: (filters?: Record<string, unknown>) => number;
const mockIsMutatingSpy = vi.fn((filters?: Record<string, unknown>) => mockIsMutatingImpl(filters));
let mockCreateAgent: ReturnType<typeof vi.fn<(input: unknown) => Promise<{ id: string }>>>;
let mockCreateTerminal: ReturnType<typeof vi.fn<(input: unknown) => Promise<Record<string, unknown>>>>;
let mockOpenWorkspace: ReturnType<typeof vi.fn<(cwd: string) => Promise<unknown>>>;
let mockCreateWorkspaceRpc: ReturnType<typeof vi.fn<(input: { cwd: string; label?: string; backend?: string }) => Promise<unknown>>>;
let mockCreatePaneRpc: ReturnType<typeof vi.fn<(input: { workspaceId: string }) => Promise<unknown>>>;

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
  }),
  useRpc: (rpc: { name?: string }) => {
    if (rpc?.name === "mux.workspace.create") return (input: { cwd: string; label?: string; backend?: string }) => mockCreateWorkspaceRpc(input);
    if (rpc?.name === "mux.pane.create") return (input: { workspaceId: string }) => mockCreatePaneRpc(input);
    return vi.fn(async () => ({}));
  },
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
    return mockCreateMutation;
  },
  useIsMutating: (filters?: Record<string, unknown>) => mockIsMutatingSpy(filters),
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

/** Expand wrapper function components (Modal, Modal.Content, NewSheetBody) while keeping stub primitives intact. */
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

const defaultWorkspaces: readonly {
  id: string;
  number: number;
  label: string;
  cwd: string | null;
  backend?: "herdr-core" | "rex" | "tmux";
  remoteMachines: readonly string[];
}[] = [
  { id: "hc:ws:1", number: 1, label: "main", cwd: "/repo", remoteMachines: [] },
];

const defaultLaunchAgents: readonly LaunchAgentOption[] = [
  { id: "claude", provider: "mux-claude", label: "Claude Code" },
];

interface NewSheetModule {
  NEW_SHEET_CREATE_MUTATION_KEY: readonly string[];
  NewSheet: (props: Record<string, unknown>) => unknown;
}

async function loadNewSheetModule(): Promise<NewSheetModule> {
  // Computed specifier: tsconfig.json checks tests without JSX; Vitest resolves new-sheet.tsx at runtime.
  const modPath = "../client/ui/new-sheet.js";
  return (await import(modPath)) as NewSheetModule;
}

interface MutateCallOptions {
  onSuccess?: (result: Record<string, unknown>) => void;
}

async function renderNewSheet(overrides: {
  instance?: HookInstance;
  open?: boolean;
  initialWorkspaceId?: string | null;
  initialTarget?: Record<string, unknown> | null;
  workspaces?: typeof defaultWorkspaces;
  launchAgents?: readonly LaunchAgentOption[];
  backends?: BackendsHealth;
  defaultLaunchBackend?: LaunchBackendWire;
  styles?: Record<string, unknown>;
  navigation?: { openAgent: ReturnType<typeof vi.fn>; openWorkspace: ReturnType<typeof vi.fn> };
  onChanged?: ReturnType<typeof vi.fn>;
  onClose?: ReturnType<typeof vi.fn>;
} = {}) {
  const inst = overrides.instance ?? activeInstance;
  activeInstance = inst;
  stateCursor = 0;
  refCursor = 0;
  effectCursor = 0;
  pendingEffects = [];
  capturedMutations = [];
  const { NewSheet, NEW_SHEET_CREATE_MUTATION_KEY } = await loadNewSheetModule();
  const navigation = overrides.navigation ?? { openAgent: vi.fn(), openWorkspace: vi.fn() };
  const onChanged = overrides.onChanged ?? vi.fn();
  const onClose = overrides.onClose ?? vi.fn();
  const tree = expandSheet(
    NewSheet({
      open: overrides.open ?? true,
      initialWorkspaceId: overrides.initialWorkspaceId !== undefined ? overrides.initialWorkspaceId : "hc:ws:1",
      ...("initialTarget" in overrides ? { initialTarget: overrides.initialTarget } : {}),
      workspaces: overrides.workspaces ?? defaultWorkspaces,
      launchAgents: overrides.launchAgents ?? defaultLaunchAgents,
      ...("backends" in overrides ? { backends: overrides.backends } : {}),
      ...("defaultLaunchBackend" in overrides ? { defaultLaunchBackend: overrides.defaultLaunchBackend } : {}),
      onClose,
      theme,
      styles: overrides.styles ?? styles,
      navigation,
      onChanged,
    }),
  );
  for (const idx of pendingEffects) {
    const entry = inst.effectSlots[idx]!;
    entry.cleanup?.();
    const cleanup = entry.effect();
    entry.cleanup = typeof cleanup === "function" ? (cleanup as () => void) : undefined;
  }
  pendingEffects = [];
  return {
    instance: inst,
    unmount: () => unmountHookInstance(inst),
    replayStrictModeEffects: () => {
      for (const entry of inst.effectSlots) {
        entry.cleanup?.();
        const cleanup = entry.effect();
        entry.cleanup = typeof cleanup === "function" ? (cleanup as () => void) : undefined;
      }
    },
    tree,
    navigation,
    onChanged,
    onClose,
    mutationOptions: capturedMutations[0],
    mutationKey: NEW_SHEET_CREATE_MUTATION_KEY,
  };
}

const textContent = (node: unknown): string => {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textContent).join("");
  return node && typeof node === "object" && "props" in node ? textContent((node as ElementNode).props?.children) : "";
};
/** The footer's polite live region: the summary, or why Start is off. */
const footerText = (tree: unknown) =>
  textContent(collectElements(tree, (el) => el.type === "View" && el.props?.["aria-live"] === "polite")[0]);
const optionRows = (tree: unknown, name: string) =>
  collectElements(tree, (el) => el.type === "Pressable" && String(el.props?.accessibilityLabel ?? "").startsWith(`${name}, `));

/** Render with the Backend option open (its chips only exist then). */
async function renderBackendOpen(overrides: Parameters<typeof renderNewSheet>[0] & { instance: HookInstance }) {
  const sheet = await renderNewSheet(overrides);
  const row = optionRows(sheet.tree, "Backend")[0];
  if (!row || (row.props!.accessibilityState as { expanded: boolean }).expanded) return sheet;
  (row.props!.onPress as () => void)();
  return renderNewSheet(overrides);
}

/** The Backend option's block: its row and, while open, the chips. */
function isBackendBlock(el: ElementNode): boolean {
  const children = el.props?.children;
  return Array.isArray(children) && (children as Array<ElementNode | null>).some(
    (child) => child?.type === "Pressable" && String(child.props?.accessibilityLabel ?? "").startsWith("Backend, "));
}

function submitStart(tree: unknown): MutateCallOptions {
  const startBtn = collectElements(tree, (el) => el.type === Button && el.props?.kind === "primary")[0];
  expect(startBtn).toBeDefined();
  const callsBefore = mockCreateMutation.mutate.mock.calls.length;
  (startBtn!.props!.onPress as () => void)();
  expect(mockCreateMutation.mutate.mock.calls.length).toBe(callsBefore + 1);
  const [variables, callOptions] = mockCreateMutation.mutate.mock.calls[callsBefore] as [unknown, MutateCallOptions | undefined];
  expect(variables).toBeUndefined();
  expect(typeof callOptions?.onSuccess).toBe("function");
  return callOptions!;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetHooks();
  mockCreateMutation = { isPending: false, error: null, mutate: vi.fn() };
  mockIsMutatingImpl = () => 0;
  mockCreateAgent = vi.fn(async () => ({ id: "ag-created" }));
  mockCreateTerminal = vi.fn(async () => ({}));
  mockOpenWorkspace = vi.fn(async () => ({
    id: "paseo-ws-1",
    agents: { create: mockCreateAgent },
    terminals: { create: mockCreateTerminal },
  }));
  mockCreateWorkspaceRpc = vi.fn(async (input: { cwd: string; label?: string }) => ({
    workspaceId: "tmux:ws:new",
    label: input.label ?? "repo",
    cwd: input.cwd,
    paneId: "tmux:%1",
    terminalId: "tmux:%1",
    attach: { command: "tmux", args: ["attach-session", "-t", "new"] },
  }));
  mockCreatePaneRpc = vi.fn(async () => ({
    workspaceId: "hc:ws:1",
    tabId: "hc:tab:2",
    paneId: "hc:p2",
    terminalId: "hc:t2",
    cwd: "/repo",
    attach: { command: "herdr-core", args: ["attach", "t2"] },
  }));
});

describe("NewSheet error toast and re-entry guard", () => {
  it("tags create mutation with a stable mutationKey, toasts on error, and still calls onChanged", async () => {
    const onChanged = vi.fn();
    const onClose = vi.fn();
    const { mutationKey } = await renderNewSheet({ onChanged, onClose });

    expect(mutationKey).toEqual(["mux", "new-sheet", "create"]);
    expect(capturedMutations).toHaveLength(1);
    const createOptions = capturedMutations[0]!;
    expect(createOptions.mutationKey).toEqual(mutationKey);
    expect(typeof createOptions.onError).toBe("function");

    (createOptions.onError as (err: unknown) => void)(new Error("Backend failed to spawn pane"));
    expect(mockToast.error).toHaveBeenCalledOnce();
    expect(mockToast.error).toHaveBeenCalledWith("Backend failed to spawn pane");
    expect(onChanged).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();

    // When the sheet stays open, the error also remains visible inline in ErrorText.
    mockCreateMutation.error = new Error("Backend failed to spawn pane");
    const { tree: failedTree } = await renderNewSheet({ onChanged, onClose });
    const inlineErrors = collectElements(failedTree, (el) => el.type === ErrorText && el.props?.error != null);
    expect(inlineErrors).toHaveLength(1);
    expect(inlineErrors[0]!.props?.error).toBe("Backend failed to spawn pane");
  });

  it("blocks create re-entry across sheet close/reopen when useIsMutating reports an in-flight create", async () => {
    // Simulate reopening the sheet (fresh hook state, local mutation.isPending === false) while a create
    // mutation is still in flight in TanStack Query's MutationCache.
    mockCreateMutation.isPending = false;
    mockIsMutatingImpl = (filters) => {
      const key = filters?.mutationKey;
      return Array.isArray(key) && key[0] === "mux" && key[1] === "new-sheet" && key[2] === "create" ? 1 : 0;
    };

    const { tree: reopenedTree, mutationKey } = await renderNewSheet();
    expect(mockIsMutatingSpy).toHaveBeenCalledWith({ mutationKey });

    const startBtn = collectElements(reopenedTree, (el) => el.type === Button && el.props?.kind === "primary")[0];
    expect(startBtn).toBeDefined();
    expect(startBtn!.props?.label).toBe("Starting Claude Code…");
    expect(startBtn!.props?.disabled).toBe(true);

    // Form controls are also disabled while a create is in flight.
    const chips = collectElements(reopenedTree, (el) => el.type === Chip);
    expect(chips.length).toBeGreaterThan(0);
    expect(chips.every((chip) => chip.props?.disabled === true)).toBe(true);
    const nameInput = collectElements(reopenedTree, (el) => el.type === TextInput)[0];
    expect(nameInput?.props?.editable).toBe(false);

    // Pressing the start button does not invoke mutate while in flight.
    (startBtn!.props!.onPress as () => void)();
    expect(mockCreateMutation.mutate).not.toHaveBeenCalled();

    // Reopening in terminal + folder mode shows "Opening…" and blocks submit from FolderField too.
    resetHooks();
    const { tree: terminalTree } = await renderNewSheet({ initialWorkspaceId: null, launchAgents: [] });
    const openBtn = collectElements(terminalTree, (el) => el.type === Button && el.props?.kind === "primary")[0];
    expect(openBtn?.props).toMatchObject({ label: "Opening…", disabled: true });
    const folderField = collectElements(terminalTree, (el) => el.type === FolderField)[0];
    expect(folderField?.props?.editable).toBe(false);
    (folderField!.props!.onSubmitEditing as () => void)();
    expect(mockCreateMutation.mutate).not.toHaveBeenCalled();

    // Local mutation.isPending also disables and guards start even when useIsMutating returns 0.
    resetHooks();
    mockIsMutatingImpl = () => 0;
    mockCreateMutation.isPending = true;
    const { tree: pendingTree } = await renderNewSheet();
    const pendingBtn = collectElements(pendingTree, (el) => el.type === Button && el.props?.kind === "primary")[0];
    expect(pendingBtn?.props).toMatchObject({ label: "Starting Claude Code…", disabled: true });
    (pendingBtn!.props!.onPress as () => void)();
    expect(mockCreateMutation.mutate).not.toHaveBeenCalled();

    // Once idle, start is enabled and pressing it invokes mutate once.
    mockCreateMutation.isPending = false;
    const { tree: idleTree } = await renderNewSheet();
    const idleBtn = collectElements(idleTree, (el) => el.type === Button && el.props?.kind === "primary")[0];
    expect(idleBtn?.props).toMatchObject({ label: "Start Claude Code", disabled: false });
    expect(footerText(idleTree)).toBe("New tab in main · herdr-core");
    (idleBtn!.props!.onPress as () => void)();
    expect(mockCreateMutation.mutate).toHaveBeenCalledOnce();
  });

  it("preserves mounted success path for agent, workspace, and note results without duplicate toasts", async () => {
    const navigation = { openAgent: vi.fn(), openWorkspace: vi.fn() };
    const onChanged = vi.fn();
    const onClose = vi.fn();
    const rendered = await renderNewSheet({ navigation, onChanged, onClose });
    const mutationOnSuccess = rendered.mutationOptions!.onSuccess as (result: Record<string, unknown>) => void;

    // Agent launch while sheet remains mounted: closes, navigates to agent, no completion toast.
    const agentCall = submitStart(rendered.tree);
    const agentResult = { agentId: "ag-1", note: null };
    mutationOnSuccess(agentResult);
    agentCall.onSuccess!(agentResult);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(navigation.openAgent).toHaveBeenCalledWith({ agentId: "ag-1" });
    expect(mockToast.show).not.toHaveBeenCalled();

    // Workspace terminal open while mounted: closes, opens paseo/terminal tab, navigates to workspace, no completion toast.
    const layoutOpen = vi.fn(() => ({ tabId: "tab-term-2", paneId: "main" }));
    const unregisterLayout = registerWorkspaceLayout(() => ({
      workspaceId: "ws-2",
      open: layoutOpen,
      focus: vi.fn(),
      close: vi.fn(),
      move: vi.fn(),
      closePane: vi.fn(),
      explorer: { show: vi.fn(), hide: vi.fn(), toggle: vi.fn() },
      get: () => ({ panes: [], tabs: [], focusedPaneId: null, focusedTabId: null, explorer: { visible: false } }),
      subscribe: () => () => {},
    }));
    try {
      const workspaceCall = submitStart(rendered.tree);
      const workspaceResult = { agentId: null, workspaceId: "ws-2", terminalId: "term-2", note: null };
      mutationOnSuccess(workspaceResult);
      workspaceCall.onSuccess!(workspaceResult);
      expect(onChanged).toHaveBeenCalledTimes(2);
      expect(onClose).toHaveBeenCalledTimes(2);
      expect(layoutOpen).toHaveBeenCalledExactlyOnceWith({ panelId: "paseo/terminal", params: { terminalId: "term-2" } });
      expect(navigation.openWorkspace).toHaveBeenCalledWith({ workspaceId: "ws-2" });
      expect(mockToast.show).not.toHaveBeenCalled();
    } finally {
      unregisterLayout();
    }

    // Note result while mounted: closes and shows the note toast exactly once (no duplicate from mutation-level onSuccess).
    const noteCall = submitStart(rendered.tree);
    const noteResult = { agentId: null, note: "Opened in external terminal" };
    mutationOnSuccess(noteResult);
    noteCall.onSuccess!(noteResult);
    expect(onChanged).toHaveBeenCalledTimes(3);
    expect(onClose).toHaveBeenCalledTimes(3);
    expect(mockToast.show).toHaveBeenCalledTimes(1);
    expect(mockToast.show).toHaveBeenCalledWith("Opened in external terminal", { variant: "info" });
  });

  it("uses the latest onClose and navigation when a create resolves after the parent re-rendered the sheet", async () => {
    const instance = createHookInstance();
    const staleNav = { openAgent: vi.fn(), openWorkspace: vi.fn() };
    const staleOnClose = vi.fn();
    const first = await renderNewSheet({ instance, navigation: staleNav, onClose: staleOnClose });
    const call = submitStart(first.tree);

    // While the create is pending, the parent re-renders the same sheet with new callbacks.
    const freshNav = { openAgent: vi.fn(), openWorkspace: vi.fn() };
    const freshOnClose = vi.fn();
    await renderNewSheet({ instance, navigation: freshNav, onClose: freshOnClose });

    call.onSuccess!({ agentId: "ag-latest", note: null });
    expect(freshOnClose).toHaveBeenCalledOnce();
    expect(freshNav.openAgent).toHaveBeenCalledWith({ agentId: "ag-latest" });
    expect(staleOnClose).not.toHaveBeenCalled();
    expect(staleNav.openAgent).not.toHaveBeenCalled();
  });

  it("does not close or navigate a reopened sheet when an unmounted create resolves, and shows a completion toast", async () => {
    const firstInstance = createHookInstance();
    const firstNav = { openAgent: vi.fn(), openWorkspace: vi.fn() };
    const firstOnChanged = vi.fn();
    const firstOnClose = vi.fn();
    const firstSheet = await renderNewSheet({
      instance: firstInstance,
      navigation: firstNav,
      onChanged: firstOnChanged,
      onClose: firstOnClose,
    });

    const firstCall = submitStart(firstSheet.tree);

    // Simulate a prop update while the create is pending (TanStack Query updates the pending mutation's hook-level
    // options on re-render) to ensure the unmounted completion toast keeps the label captured at submission time.
    mockCreateMutation.isPending = true;
    const updatedWorkspaces = [
      { id: "hc:ws:1", number: 1, label: "renamed-later", cwd: "/repo", remoteMachines: [] as readonly string[] },
    ];
    const firstRerendered = await renderNewSheet({
      instance: firstInstance,
      workspaces: updatedWorkspaces,
      navigation: firstNav,
      onChanged: firstOnChanged,
      onClose: firstOnClose,
    });
    const latestFirstMutationOnSuccess = firstRerendered.mutationOptions!.onSuccess as (result: Record<string, unknown>) => void;

    // User closes the first sheet while create is still in flight, then reopens a brand-new sheet instance.
    firstSheet.unmount();

    mockCreateMutation.isPending = false;
    mockIsMutatingImpl = (filters) => {
      const key = filters?.mutationKey;
      return Array.isArray(key) && key[0] === "mux" && key[1] === "new-sheet" && key[2] === "create" ? 1 : 0;
    };
    const secondInstance = createHookInstance();
    const secondNav = { openAgent: vi.fn(), openWorkspace: vi.fn() };
    const secondOnChanged = vi.fn();
    const secondOnClose = vi.fn();
    const secondSheet = await renderNewSheet({
      instance: secondInstance,
      navigation: secondNav,
      onChanged: secondOnChanged,
      onClose: secondOnClose,
    });
    const secondBtn = collectElements(secondSheet.tree, (el) => el.type === Button && el.props?.kind === "primary")[0];
    expect(secondBtn?.props).toMatchObject({ label: "Starting Claude Code…", disabled: true });

    // Old mutation resolves after unmount: TanStack Query invokes hook-level onSuccess only (skipping call-level
    // onSuccess because the old observer unsubscribed on unmount).
    const resolved = { agentId: "ag-old", note: null };
    latestFirstMutationOnSuccess(resolved);

    expect(firstOnChanged).toHaveBeenCalledOnce();
    expect(firstOnClose).not.toHaveBeenCalled();
    expect(secondOnClose).not.toHaveBeenCalled();
    expect(firstNav.openAgent).not.toHaveBeenCalled();
    expect(firstNav.openWorkspace).not.toHaveBeenCalled();
    expect(secondNav.openAgent).not.toHaveBeenCalled();
    expect(secondNav.openWorkspace).not.toHaveBeenCalled();
    expect(mockToast.show).toHaveBeenCalledOnce();
    expect(mockToast.show).toHaveBeenCalledWith("Started Claude Code in main", { variant: "success" });

    // Belt-and-suspenders: even if a custom harness invokes the old call-level onSuccess after unmount, it is a no-op.
    firstCall.onSuccess!(resolved);
    expect(firstOnClose).not.toHaveBeenCalled();
    expect(secondOnClose).not.toHaveBeenCalled();
    expect(firstNav.openAgent).not.toHaveBeenCalled();
    expect(secondNav.openAgent).not.toHaveBeenCalled();
    expect(mockToast.show).toHaveBeenCalledOnce();

    secondSheet.unmount();
  });

  it("shows the note or terminal completion toast when an unmounted create resolves", async () => {
    // Note result after unmount: shows result.note once as info, never closes or navigates.
    const noteInstance = createHookInstance();
    const noteNav = { openAgent: vi.fn(), openWorkspace: vi.fn() };
    const noteOnChanged = vi.fn();
    const noteOnClose = vi.fn();
    const noteSheet = await renderNewSheet({
      instance: noteInstance,
      navigation: noteNav,
      onChanged: noteOnChanged,
      onClose: noteOnClose,
    });
    const noteMutationOnSuccess = noteSheet.mutationOptions!.onSuccess as (result: Record<string, unknown>) => void;
    const noteCall = submitStart(noteSheet.tree);
    noteSheet.unmount();

    const noteResult = { agentId: null, note: "Opened a new terminal in main. Open it from the list below." };
    noteMutationOnSuccess(noteResult);
    noteCall.onSuccess!(noteResult);
    expect(noteOnChanged).toHaveBeenCalledOnce();
    expect(noteOnClose).not.toHaveBeenCalled();
    expect(noteNav.openAgent).not.toHaveBeenCalled();
    expect(noteNav.openWorkspace).not.toHaveBeenCalled();
    expect(mockToast.show).toHaveBeenCalledOnce();
    expect(mockToast.show).toHaveBeenCalledWith("Opened a new terminal in main. Open it from the list below.", { variant: "info" });

    // Terminal creation after unmount: shows terminal completion toast once as success.
    mockToast.show.mockClear();
    const termInstance = createHookInstance();
    const termNav = { openAgent: vi.fn(), openWorkspace: vi.fn() };
    const termOnChanged = vi.fn();
    const termOnClose = vi.fn();
    const termSheet = await renderNewSheet({
      instance: termInstance,
      launchAgents: [],
      navigation: termNav,
      onChanged: termOnChanged,
      onClose: termOnClose,
    });
    const termMutationOnSuccess = termSheet.mutationOptions!.onSuccess as (result: Record<string, unknown>) => void;
    const termCall = submitStart(termSheet.tree);
    termSheet.unmount();

    const termResult = { agentId: null, workspaceId: "ws-2", note: null };
    termMutationOnSuccess(termResult);
    termCall.onSuccess!(termResult);
    expect(termOnChanged).toHaveBeenCalledOnce();
    expect(termOnClose).not.toHaveBeenCalled();
    expect(termNav.openWorkspace).not.toHaveBeenCalled();
    expect(mockToast.show).toHaveBeenCalledOnce();
    expect(mockToast.show).toHaveBeenCalledWith("Opened terminal in main", { variant: "success" });
  });

  it("keeps mountedRef true across React StrictMode effect replay", async () => {
    const navigation = { openAgent: vi.fn(), openWorkspace: vi.fn() };
    const onChanged = vi.fn();
    const onClose = vi.fn();
    const sheet = await renderNewSheet({ navigation, onChanged, onClose });
    // StrictMode runs effect cleanup then re-runs the effect while the component stays mounted.
    sheet.replayStrictModeEffects();

    const mutationOnSuccess = sheet.mutationOptions!.onSuccess as (result: Record<string, unknown>) => void;
    const call = submitStart(sheet.tree);
    const result = { agentId: "ag-strict", note: null };
    mutationOnSuccess(result);
    call.onSuccess!(result);

    expect(onChanged).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
    expect(navigation.openAgent).toHaveBeenCalledWith({ agentId: "ag-strict" });
    expect(mockToast.show).not.toHaveBeenCalled();
  });
});

function multiBackends(overrides: Partial<BackendsHealth> = {}): BackendsHealth {
  return {
    mode: "auto",
    herdrCore: { enabled: true, available: true, version: "0.2.0", terminals: 1, error: null },
    rex: { enabled: true, available: false, version: null, sessions: 0, error: "not running" },
    tmux: { enabled: true, available: true, version: "3.4", sessions: 1, error: null },
    ...overrides,
  };
}

describe("NewSheet workspace passthrough and launch backend selector (Issue #163)", () => {
  it("shows Backend chips defaulted to the workspace's own backend and passes muxWorkspaceId (without muxBackend) when launching in place", async () => {
    const instance = createHookInstance();
    const sheet = await renderBackendOpen({
      instance,
      initialWorkspaceId: "hc:ws:1",
      backends: multiBackends(),
      defaultLaunchBackend: "tmux",
    });

    // Multi-backend mode renders workspaces inside a SortSheet-style radiogroup card with abbreviated cwd & owning backend.
    const inSection = collectElements(sheet.tree, (el) => el.type === SheetSection && el.props?.label === "In")[0]!;
    const inRadios = collectElements(inSection, (el) => el.type === "Pressable" && el.props?.accessibilityRole === "radio");
    expect(inRadios.map((r) => r.props?.accessibilityLabel)).toEqual([
      expect.stringContaining("main, herdr-core"),
      "New folder…",
    ]);
    expect(inRadios[0]!.props?.accessibilityState).toMatchObject({ checked: true });
    // FolderField stays hidden when an existing workspace is selected.
    expect(collectElements(sheet.tree, (el) => el.type === FolderField)).toEqual([]);

    // Backend selector stays visible for local workspaces with a folder and defaults to the workspace's backend (not defaultLaunchBackend).
    const backendSections = collectElements(sheet.tree, (el) => el.type === "View" && isBackendBlock(el));
    expect(backendSections).toHaveLength(1);
    const backendChips = collectElements(backendSections[0], (el) => el.type === Chip);
    expect(backendChips.map((c) => [c.props?.label, c.props?.selected])).toEqual([
      ["Auto", false],
      ["herdr-core", true],
      ["tmux", false],
    ]);

    const result = await (sheet.mutationOptions!.mutationFn as () => Promise<unknown>)();
    expect(result).toEqual({ agentId: "ag-created", note: null });
    expect(mockCreateAgent).toHaveBeenCalledOnce();
    expect(mockCreateAgent).toHaveBeenCalledWith({
      title: "main",
      config: {
        provider: "mux-claude/native-default",
        options: { muxWorkspaceId: "hc:ws:1" },
      },
    });

    // Switching to Terminal without changing Backend still calls mux.pane.create on the workspace.
    const termChip = collectElements(sheet.tree, (el) => el.type === Chip && el.props?.label === "Terminal")[0]!;
    (termChip.props!.onPress as () => void)();
    const termSheet = await renderBackendOpen({
      instance,
      initialWorkspaceId: "hc:ws:1",
      backends: multiBackends(),
      defaultLaunchBackend: "tmux",
    });
    await (termSheet.mutationOptions!.mutationFn as () => Promise<unknown>)();
    expect(mockCreatePaneRpc).toHaveBeenCalledWith({ workspaceId: "hc:ws:1" });
    expect(mockCreateWorkspaceRpc).not.toHaveBeenCalled();
  });

  it("allows selecting a different backend for an existing local workspace's folder (Agent and Terminal) and restores workspaceId when switched back", async () => {
    const workspaces = [
      { id: "hc:ws:1", number: 1, label: "paseo-mux", cwd: "/home/yue/repo/quipu", remoteMachines: [] as readonly string[] },
    ];
    const backends = multiBackends();
    const instance = createHookInstance();
    const initial = await renderBackendOpen({
      instance,
      initialWorkspaceId: "hc:ws:1",
      workspaces,
      backends,
      defaultLaunchBackend: "herdr-core",
    });

    // Pick tmux instead of the workspace's herdr-core backend.
    const tmuxChip = collectElements(
      collectElements(initial.tree, (el) => el.type === "View" && isBackendBlock(el))[0],
      (el) => el.type === Chip && el.props?.label === "tmux",
    )[0]!;
    (tmuxChip.props!.onPress as () => void)();
    const onTmux = await renderBackendOpen({
      instance,
      initialWorkspaceId: "hc:ws:1",
      workspaces,
      backends,
      defaultLaunchBackend: "herdr-core",
    });

    const primaryBtn = collectElements(onTmux.tree, (el) => el.type === Button && el.props?.kind === "primary")[0]!;
    expect(primaryBtn.props?.label).toBe("Start Claude Code");
    expect(footerText(onTmux.tree)).toBe("New tmux pane in ~/repo/quipu");

    await (onTmux.mutationOptions!.mutationFn as () => Promise<unknown>)();
    expect(mockOpenWorkspace).toHaveBeenLastCalledWith("/home/yue/repo/quipu");
    expect(mockCreateAgent).toHaveBeenLastCalledWith({
      title: "quipu",
      config: {
        provider: "mux-claude/native-default",
        options: { muxBackend: "tmux" },
      },
    });

    // Switch to Terminal on tmux: calls mux.workspace.create with backend instead of mux.pane.create on hc:ws:1.
    const termChip = collectElements(onTmux.tree, (el) => el.type === Chip && el.props?.label === "Terminal")[0]!;
    (termChip.props!.onPress as () => void)();
    const termOnTmux = await renderBackendOpen({
      instance,
      initialWorkspaceId: "hc:ws:1",
      workspaces,
      backends,
      defaultLaunchBackend: "herdr-core",
    });
    await (termOnTmux.mutationOptions!.mutationFn as () => Promise<unknown>)();
    expect(mockCreateWorkspaceRpc).toHaveBeenLastCalledWith({ cwd: "/home/yue/repo/quipu", backend: "tmux" });
    expect(mockCreatePaneRpc).not.toHaveBeenCalled();

    // Pick Auto: still launches in workspace.cwd with muxBackend: "auto" (no muxWorkspaceId).
    const agentChip = collectElements(termOnTmux.tree, (el) => el.type === Chip && el.props?.label === "Claude Code")[0]!;
    (agentChip.props!.onPress as () => void)();
    const autoChip = collectElements(
      collectElements(termOnTmux.tree, (el) => el.type === "View" && isBackendBlock(el))[0],
      (el) => el.type === Chip && el.props?.label === "Auto",
    )[0]!;
    (autoChip.props!.onPress as () => void)();
    const onAuto = await renderBackendOpen({
      instance,
      initialWorkspaceId: "hc:ws:1",
      workspaces,
      backends,
      defaultLaunchBackend: "herdr-core",
    });
    await (onAuto.mutationOptions!.mutationFn as () => Promise<unknown>)();
    expect(mockCreateAgent).toHaveBeenLastCalledWith({
      title: "quipu",
      config: {
        provider: "mux-claude/native-default",
        options: { muxBackend: "auto" },
      },
    });

    // Switch back to herdr-core (workspace's own backend): restores direct muxWorkspaceId targeting.
    const hcChip = collectElements(
      collectElements(onAuto.tree, (el) => el.type === "View" && isBackendBlock(el))[0],
      (el) => el.type === Chip && el.props?.label === "herdr-core",
    )[0]!;
    (hcChip.props!.onPress as () => void)();
    const backToHc = await renderBackendOpen({
      instance,
      initialWorkspaceId: "hc:ws:1",
      workspaces,
      backends,
      defaultLaunchBackend: "herdr-core",
    });
    const restoredBtn = collectElements(backToHc.tree, (el) => el.type === Button && el.props?.kind === "primary")[0]!;
    expect(restoredBtn.props?.label).toBe("Start Claude Code");
    expect(footerText(backToHc.tree)).toBe("New tab in paseo-mux · herdr-core");
    await (backToHc.mutationOptions!.mutationFn as () => Promise<unknown>)();
    expect(mockCreateAgent).toHaveBeenLastCalledWith({
      title: "paseo-mux",
      config: {
        provider: "mux-claude/native-default",
        options: { muxWorkspaceId: "hc:ws:1" },
      },
    });
  });

  it("keeps Backend selector visible when picking a workspace chip from header and preserves explicit backend selection across In switches", async () => {
    const workspaces = [
      { id: "tmux:ws:paseo-mux", number: 1, label: "paseo-mux", cwd: "/home/yue/repo/quipu", remoteMachines: [] as readonly string[] },
    ];
    const backends = multiBackends();
    const instance = createHookInstance();

    // Opened from header ("New folder…"): defaults to defaultLaunchBackend ("herdr-core").
    const initial = await renderBackendOpen({
      instance,
      initialWorkspaceId: null,
      workspaces,
      backends,
      defaultLaunchBackend: "herdr-core",
    });
    const wsRadio = collectElements(
      collectElements(initial.tree, (el) => el.type === SheetSection && el.props?.label === "In")[0],
      (el) => el.type === "Pressable" && el.props?.accessibilityRole === "radio" && String(el.props?.accessibilityLabel ?? "").includes("paseo-mux, tmux"),
    )[0]!;
    (wsRadio.props!.onPress as () => void)();

    // Selecting the tmux workspace without an explicit backend pick keeps Backend visible and highlights tmux.
    const onWs = await renderBackendOpen({
      instance,
      initialWorkspaceId: null,
      workspaces,
      backends,
      defaultLaunchBackend: "herdr-core",
    });
    const wsBackendChips = collectElements(
      collectElements(onWs.tree, (el) => el.type === "View" && isBackendBlock(el))[0],
      (el) => el.type === Chip,
    );
    expect(wsBackendChips.map((c) => [c.props?.label, c.props?.selected])).toEqual([
      ["Auto", false],
      ["herdr-core", false],
      ["tmux", true],
    ]);

    // Switching back to "New folder…" restores defaultLaunchBackend ("herdr-core") and expands FolderField without raw backticks.
    const newFolderRadio = collectElements(
      collectElements(onWs.tree, (el) => el.type === SheetSection && el.props?.label === "In")[0],
      (el) => el.type === "Pressable" && el.props?.accessibilityRole === "radio" && el.props?.accessibilityLabel === "New folder…",
    )[0]!;
    (newFolderRadio.props!.onPress as () => void)();
    const backToFolder = await renderBackendOpen({
      instance,
      initialWorkspaceId: null,
      workspaces,
      backends,
      defaultLaunchBackend: "herdr-core",
    });
    expect(collectElements(backToFolder.tree, (el) => el.type === FolderField)).toHaveLength(1);
    const inText = collectElements(
      collectElements(backToFolder.tree, (el) => el.type === SheetSection && el.props?.label === "In")[0],
      (el) => el.type === "Text",
    ).map((t) => String(t.props?.children ?? "")).join("");
    expect(inText).not.toContain("`~`");
    expect(inText).toContain("~");
    const folderBackendChips = collectElements(
      collectElements(backToFolder.tree, (el) => el.type === "View" && isBackendBlock(el))[0],
      (el) => el.type === Chip,
    );
    expect(folderBackendChips.find((c) => c.props?.label === "herdr-core")?.props?.selected).toBe(true);

    // Explicitly pick herdr-core, then select the tmux workspace: explicit backend choice stays active.
    (folderBackendChips.find((c) => c.props?.label === "herdr-core")!.props!.onPress as () => void)();
    const wsRadioAgain = collectElements(
      collectElements(backToFolder.tree, (el) => el.type === SheetSection && el.props?.label === "In")[0],
      (el) => el.type === "Pressable" && el.props?.accessibilityRole === "radio" && String(el.props?.accessibilityLabel ?? "").includes("paseo-mux, tmux"),
    )[0]!;
    (wsRadioAgain.props!.onPress as () => void)();
    const explicitOnWs = await renderBackendOpen({
      instance,
      initialWorkspaceId: null,
      workspaces,
      backends,
      defaultLaunchBackend: "herdr-core",
    });
    const explicitBackendChips = collectElements(
      collectElements(explicitOnWs.tree, (el) => el.type === "View" && isBackendBlock(el))[0],
      (el) => el.type === Chip,
    );
    expect(explicitBackendChips.find((c) => c.props?.label === "herdr-core")?.props?.selected).toBe(true);
    await (explicitOnWs.mutationOptions!.mutationFn as () => Promise<unknown>)();
    expect(mockCreateAgent).toHaveBeenLastCalledWith({
      title: "quipu",
      config: {
        provider: "mux-claude/native-default",
        options: { muxBackend: "herdr-core" },
      },
    });
  });

  it("hides Backend selector for remote workspaces and workspaces without a folder", async () => {
    const backends = multiBackends();
    const remoteWs = [
      { id: "hc:ws:r1", number: 1, label: "remote", cwd: "/srv/app", remoteMachines: ["homelab"] as readonly string[] },
    ];
    const remoteSheet = await renderNewSheet({
      initialWorkspaceId: "hc:ws:r1",
      workspaces: remoteWs,
      backends,
      defaultLaunchBackend: "tmux",
    });
    expect(collectElements(remoteSheet.tree, (el) => el.type === "View" && isBackendBlock(el))).toEqual([]);

    resetHooks();
    const folderlessWs = [
      { id: "tmux:ws:0", number: 0, label: "0", cwd: null, remoteMachines: [] as readonly string[] },
    ];
    const folderlessSheet = await renderNewSheet({
      initialWorkspaceId: "tmux:ws:0",
      workspaces: folderlessWs,
      backends,
      defaultLaunchBackend: "herdr-core",
    });
    expect(collectElements(folderlessSheet.tree, (el) => el.type === "View" && isBackendBlock(el))).toEqual([]);
  });

  it("hides Backend chips and omits backend param for single-backend or non-auto modes", async () => {
    const singleAvailable = multiBackends({
      tmux: { enabled: true, available: false, version: null, sessions: 0, error: "missing" },
    });
    const nonAuto = multiBackends({ mode: "herdr-core" });

    for (const backends of [undefined, singleAvailable, nonAuto]) {
      resetHooks();
      const instance = createHookInstance();
      const initial = await renderBackendOpen({ instance, initialWorkspaceId: null, backends, defaultLaunchBackend: "tmux" });
      expect(collectElements(initial.tree, (el) => el.type === "View" && isBackendBlock(el))).toEqual([]);

      const folderField = collectElements(initial.tree, (el) => el.type === FolderField)[0]!;
      (folderField.props!.onChangeText as (v: string) => void)("/repo/new");
      const ready = await renderBackendOpen({ instance, initialWorkspaceId: null, backends, defaultLaunchBackend: "tmux" });

      mockCreateAgent.mockClear();
      await (ready.mutationOptions!.mutationFn as () => Promise<unknown>)();
      expect(mockCreateAgent).toHaveBeenCalledWith({
        title: "new",
        config: { provider: "mux-claude/native-default" },
      });

      // Switch to Terminal and verify backend is also omitted from mux.workspace.create.
      const termChip = collectElements(ready.tree, (el) => el.type === Chip && el.props?.label === "Terminal")[0]!;
      (termChip.props!.onPress as () => void)();
      const termReady = await renderBackendOpen({ instance, initialWorkspaceId: null, backends, defaultLaunchBackend: "tmux" });
      mockCreateWorkspaceRpc.mockClear();
      await (termReady.mutationOptions!.mutationFn as () => Promise<unknown>)();
      expect(mockCreateWorkspaceRpc).toHaveBeenCalledWith({ cwd: "/repo/new" });
    }
  });

  it("shows Backend chips for New folder when backendMode is auto and >= 2 backends are available, defaults to defaultLaunchBackend, and applies selection to both Agent and Terminal", async () => {
    const backends = multiBackends(); // herdr-core + tmux available, rex unavailable
    const instance = createHookInstance();
    const initial = await renderBackendOpen({
      instance,
      initialWorkspaceId: null,
      backends,
      defaultLaunchBackend: "tmux",
    });

    const backendSections = collectElements(initial.tree, (el) => el.type === "View" && isBackendBlock(el));
    expect(backendSections).toHaveLength(1);
    const backendChips = collectElements(backendSections[0], (el) => el.type === Chip);
    expect(backendChips.map((c) => [c.props?.label, c.props?.selected])).toEqual([
      ["Auto", false],
      ["herdr-core", false],
      ["tmux", true],
    ]);

    // Type a folder and launch Agent with default ("tmux").
    const folderField = collectElements(initial.tree, (el) => el.type === FolderField)[0]!;
    (folderField.props!.onChangeText as (v: string) => void)("/repo/app");
    const withFolder = await renderBackendOpen({
      instance,
      initialWorkspaceId: null,
      backends,
      defaultLaunchBackend: "tmux",
    });
    await (withFolder.mutationOptions!.mutationFn as () => Promise<unknown>)();
    expect(mockCreateAgent).toHaveBeenLastCalledWith({
      title: "app",
      config: {
        provider: "mux-claude/native-default",
        options: { muxBackend: "tmux" },
      },
    });

    // Explicitly pick "Auto" (overriding defaultLaunchBackend="tmux") and launch Agent.
    const autoChip = collectElements(
      collectElements(withFolder.tree, (el) => el.type === "View" && isBackendBlock(el))[0],
      (el) => el.type === Chip && el.props?.label === "Auto",
    )[0]!;
    (autoChip.props!.onPress as () => void)();
    const withAuto = await renderBackendOpen({
      instance,
      initialWorkspaceId: null,
      backends,
      defaultLaunchBackend: "tmux",
    });
    await (withAuto.mutationOptions!.mutationFn as () => Promise<unknown>)();
    expect(mockCreateAgent).toHaveBeenLastCalledWith({
      title: "app",
      config: {
        provider: "mux-claude/native-default",
        options: { muxBackend: "auto" },
      },
    });

    // Pick "herdr-core" and switch to Terminal: passes backend to mux.workspace.create.
    const hcChip = collectElements(
      collectElements(withAuto.tree, (el) => el.type === "View" && isBackendBlock(el))[0],
      (el) => el.type === Chip && el.props?.label === "herdr-core",
    )[0]!;
    (hcChip.props!.onPress as () => void)();
    const termChip = collectElements(withAuto.tree, (el) => el.type === Chip && el.props?.label === "Terminal")[0]!;
    (termChip.props!.onPress as () => void)();
    const withTerminal = await renderBackendOpen({
      instance,
      initialWorkspaceId: null,
      backends,
      defaultLaunchBackend: "tmux",
    });
    await (withTerminal.mutationOptions!.mutationFn as () => Promise<unknown>)();
    expect(mockCreateWorkspaceRpc).toHaveBeenLastCalledWith({ cwd: "/repo/app", backend: "herdr-core" });
  });

  it("keeps an unavailable defaultLaunchBackend selected (no silent fallback to Auto), lets the user override it, and propagates explicit backend errors cleanly", async () => {
    const backends = multiBackends(); // rex is unavailable, herdr-core + tmux are available
    const instance = createHookInstance();
    const initial = await renderBackendOpen({
      instance,
      initialWorkspaceId: null,
      backends,
      defaultLaunchBackend: "rex",
    });

    const backendSection = collectElements(initial.tree, (el) => el.type === "View" && isBackendBlock(el))[0]!;
    const backendChips = collectElements(backendSection, (el) => el.type === Chip);
    expect(backendChips.map((c) => [c.props?.label, c.props?.selected])).toEqual([
      ["Auto", false],
      ["herdr-core", false],
      ["tmux", false],
      ["Rex (Experimental, unavailable)", true],
    ]);

    // Submitting without changing chips passes defaultLaunchBackend ("rex") so the server fails cleanly without fallback.
    const folderField = collectElements(initial.tree, (el) => el.type === FolderField)[0]!;
    (folderField.props!.onChangeText as (v: string) => void)("/repo/fail");
    const withFolder = await renderBackendOpen({
      instance,
      initialWorkspaceId: null,
      backends,
      defaultLaunchBackend: "rex",
    });
    mockCreateAgent.mockRejectedValueOnce(new Error("Rex backend is unavailable"));
    await expect((withFolder.mutationOptions!.mutationFn as () => Promise<unknown>)()).rejects.toThrow("Rex backend is unavailable");
    expect(mockCreateAgent).toHaveBeenLastCalledWith({
      title: "fail",
      config: {
        provider: "mux-claude/native-default",
        options: { muxBackend: "rex" },
      },
    });

    // User can explicitly override to tmux, then re-select Rex (unavailable), and Terminal errors propagate cleanly too.
    const tmuxChip = backendChips.find((c) => c.props?.label === "tmux")!;
    (tmuxChip.props!.onPress as () => void)();
    const termChip = collectElements(withFolder.tree, (el) => el.type === Chip && el.props?.label === "Terminal")[0]!;
    (termChip.props!.onPress as () => void)();
    const withTmux = await renderBackendOpen({
      instance,
      initialWorkspaceId: null,
      backends,
      defaultLaunchBackend: "rex",
    });
    mockCreateWorkspaceRpc.mockRejectedValueOnce(new Error("tmux backend is unavailable"));
    await expect((withTmux.mutationOptions!.mutationFn as () => Promise<unknown>)()).rejects.toThrow("tmux backend is unavailable");
    expect(mockCreateWorkspaceRpc).toHaveBeenLastCalledWith({ cwd: "/repo/fail", backend: "tmux" });

    const rexChip = collectElements(
      collectElements(withTmux.tree, (el) => el.type === "View" && isBackendBlock(el))[0],
      (el) => el.type === Chip && el.props?.label === "Rex (Experimental, unavailable)",
    )[0]!;
    (rexChip.props!.onPress as () => void)();
    const backToRex = await renderBackendOpen({
      instance,
      initialWorkspaceId: null,
      backends,
      defaultLaunchBackend: "rex",
    });
    const backToRexChips = collectElements(
      collectElements(backToRex.tree, (el) => el.type === "View" && isBackendBlock(el))[0],
      (el) => el.type === Chip,
    );
    expect(backToRexChips.find((c) => c.props?.label === "Rex (Experimental, unavailable)")?.props?.selected).toBe(true);
  });

  it("draws the focus ring on the Name row while its input is focused, and clears it on blur", async () => {
    const ring = { outlineWidth: 2 };
    const taggedStyles = new Proxy(
      { focusedInset: ring } as Record<string, unknown>,
      { get: (target, key) => (typeof key === "string" && key in target ? target[key] : {}) },
    );
    const nameRow = (tree: unknown) => collectElements(tree, (el) =>
      el.type === "View" && Array.isArray(el.props?.children) &&
      (el.props.children as ElementNode[]).some((child) => child?.type === TextInput && child.props?.accessibilityLabel === "Name"))[0]!;
    const nameInput = (tree: unknown) => collectElements(tree, (el) => el.type === TextInput && el.props?.accessibilityLabel === "Name")[0]!;

    const instance = createHookInstance();
    const initial = await renderNewSheet({ instance, styles: taggedStyles });
    expect(nameRow(initial.tree).props?.style).not.toContain(ring);

    (nameInput(initial.tree).props!.onFocus as () => void)();
    const focused = await renderNewSheet({ instance, styles: taggedStyles });
    expect(nameRow(focused.tree).props?.style).toContain(ring);

    (nameInput(focused.tree).props!.onBlur as () => void)();
    const blurred = await renderNewSheet({ instance, styles: taggedStyles });
    expect(nameRow(blurred.tree).props?.style).not.toContain(ring);
  });

  it("prefills FolderField when opened from a merged project group whose local workspaces share one directory", async () => {
    const workspaces = [
      { id: "hc:ws:1", number: 1, label: "paseo-mux", cwd: "/Users/yue/Repo/paseo-mux", backend: "herdr-core" as const, remoteMachines: [] },
      { id: "tmux:ws:2", number: 2, label: "paseo-mux", cwd: "/Users/yue/Repo/paseo-mux", backend: "tmux" as const, remoteMachines: [] },
    ];
    const instance = createHookInstance();
    const rendered = await renderNewSheet({
      instance,
      initialWorkspaceId: null,
      initialTarget: {
        kind: "folder",
        folder: "/Users/yue/Repo/paseo-mux",
        workspaceIds: ["hc:ws:1", "tmux:ws:2"],
      },
      workspaces,
      backends: multiBackends(),
    });

    const folderField = collectElements(rendered.tree, (el) => el.type === FolderField)[0];
    expect(folderField).toBeDefined();
    expect(folderField!.props?.value).toBe("/Users/yue/Repo/paseo-mux");
    const startBtn = collectElements(rendered.tree, (el) => el.type === Button && el.props?.kind === "primary")[0]!;
    expect(startBtn.props?.disabled).toBe(false);
    expect(startBtn.props?.label).toBe("Start Claude Code");
    expect(footerText(rendered.tree)).toBe("New pane in /Users/yue/Repo/paseo-mux · Auto backend");
  });

  it("shows a chooser instead of an empty New folder when merged project workspaces differ or are remote-only", async () => {
    const remoteWorkspaces = [
      { id: "hc:ws:r1", number: 1, label: "api", cwd: "/srv/api", backend: "herdr-core" as const, remoteMachines: ["box-a"] },
      { id: "hc:ws:r2", number: 2, label: "api", cwd: "/srv/api", backend: "herdr-core" as const, remoteMachines: ["box-b"] },
    ];
    const instance = createHookInstance();
    const initial = await renderNewSheet({
      instance,
      initialWorkspaceId: null,
      initialTarget: {
        kind: "choose",
        workspaceIds: ["hc:ws:r1", "hc:ws:r2"],
        title: "api",
        sharedFolder: "/srv/api",
      },
      workspaces: remoteWorkspaces,
    });

    // Starts in chooser mode (not empty FolderField) and defaults to Terminal because all targets are remote.
    expect(collectElements(initial.tree, (el) => el.type === FolderField)).toEqual([]);
    const startBtn = collectElements(initial.tree, (el) => el.type === Button && el.props?.kind === "primary")[0]!;
    expect(startBtn.props?.disabled).toBe(true);
    expect(startBtn.props?.label).toBe("Choose a workspace");
    const termChip = collectElements(initial.tree, (el) => el.type === Chip && el.props?.label === "Terminal")[0]!;
    expect(termChip.props?.selected).toBe(true);

    // Picking one of the remote workspaces enables Start for that workspace.
    const inSection = collectElements(initial.tree, (el) => el.type === SheetSection && el.props?.label === "In")[0]!;
    const boxARadio = collectElements(inSection, (el) => el.type === "Pressable" && el.props?.accessibilityRole === "radio" && String(el.props?.accessibilityLabel ?? "").includes("box-a"))[0]!;
    (boxARadio.props!.onPress as () => void)();
    const picked = await renderNewSheet({
      instance,
      initialWorkspaceId: null,
      initialTarget: {
        kind: "choose",
        workspaceIds: ["hc:ws:r1", "hc:ws:r2"],
        title: "api",
        sharedFolder: "/srv/api",
      },
      workspaces: remoteWorkspaces,
    });
    const pickedStart = collectElements(picked.tree, (el) => el.type === Button && el.props?.kind === "primary")[0]!;
    expect(pickedStart.props?.disabled).toBe(false);
    expect(pickedStart.props?.label).toBe("Open terminal");
    expect(footerText(picked.tree)).toBe("New tab in api · herdr-core");

    // Switching explicitly to "New folder…" still has sharedFolder prefilled.
    const newFolderRadio = collectElements(picked.tree, (el) => el.type === "Pressable" && el.props?.accessibilityRole === "radio" && el.props?.accessibilityLabel === "New folder…")[0]!;
    (newFolderRadio.props!.onPress as () => void)();
    const switchedToFolder = await renderNewSheet({
      instance,
      initialWorkspaceId: null,
      initialTarget: {
        kind: "choose",
        workspaceIds: ["hc:ws:r1", "hc:ws:r2"],
        title: "api",
        sharedFolder: "/srv/api",
      },
      workspaces: remoteWorkspaces,
    });
    expect(collectElements(switchedToFolder.tree, (el) => el.type === FolderField)[0]!.props?.value).toBe("/srv/api");
  });

  it("supports searching within the scrollable SortSheet-style card, disambiguates duplicate workspace names by home path, and blocks Rex + Terminal (#249 QA-17)", async () => {
    const manyWorkspaces = Array.from({ length: 10 }, (_, idx) => ({
      id: `ws-${idx + 1}`,
      number: idx + 1,
      label: idx < 2 ? "paseo-mux" : `project-${idx + 1}`,
      cwd:
        idx === 0
          ? "/Users/yue/Repo/paseo-mux"
          : idx === 1
            ? "/Users/yue/Repo/paseo-mux/.worktrees/ui"
            : `/repo/project-${idx + 1}`,
      backend: "herdr-core" as const,
      remoteMachines: [],
    }));
    const instance = createHookInstance();
    const initial = await renderNewSheet({
      instance,
      initialWorkspaceId: "ws-10",
      workspaces: manyWorkspaces,
    });

    const inSection = collectElements(initial.tree, (el) => el.type === SheetSection && el.props?.label === "In")[0]!;
    const filterInput = collectElements(inSection, (el) => el.type === TextInput && el.props?.accessibilityLabel === "Filter workspaces")[0];
    expect(filterInput).toBeDefined();

    // Renders inside a bounded ScrollView radiogroup without collapsing chips, disambiguating same-named workspaces with ~/... paths.
    const scrollView = collectElements(inSection, (el) => el.type === "ScrollView")[0]!;
    expect(scrollView).toBeDefined();
    const radios = collectElements(inSection, (el) => el.type === "Pressable" && el.props?.accessibilityRole === "radio");
    expect(radios).toHaveLength(11);
    expect(radios[0]!.props?.accessibilityLabel).toContain("~/Repo/paseo-mux");
    expect(radios[1]!.props?.accessibilityLabel).toContain("~/Repo/paseo-mux/.worktrees/ui");
    expect(radios[9]!.props?.accessibilityState).toMatchObject({ checked: true });
    expect(radios[10]!.props?.accessibilityLabel).toBe("New folder…");

    // Filtering narrows the list immediately by label/cwd.
    (filterInput!.props!.onChangeText as (v: string) => void)("project-7");
    const filtered = await renderNewSheet({
      instance,
      initialWorkspaceId: "ws-10",
      workspaces: manyWorkspaces,
    });
    const filteredIn = collectElements(filtered.tree, (el) => el.type === SheetSection && el.props?.label === "In")[0]!;
    expect(
      collectElements(filteredIn, (el) => el.type === "Pressable" && el.props?.accessibilityRole === "radio").map((r) => r.props?.accessibilityLabel),
    ).toEqual([
      expect.stringContaining("project-7"),
      "New folder…",
    ]);

    // Unmatched search shows empty hint while keeping "New folder…" selectable.
    (filterInput!.props!.onChangeText as (v: string) => void)("no-such-workspace");
    const empty = await renderNewSheet({
      instance,
      initialWorkspaceId: "ws-10",
      workspaces: manyWorkspaces,
    });
    const emptyIn = collectElements(empty.tree, (el) => el.type === SheetSection && el.props?.label === "In")[0]!;
    expect(
      collectElements(emptyIn, (el) => el.type === "Pressable" && el.props?.accessibilityRole === "radio").map((r) => r.props?.accessibilityLabel),
    ).toEqual(["New folder…"]);

    // Remote Rex workspace + Terminal disables submit with a clear warning (QA-17).
    const rexInstance = createHookInstance();
    const rexSheet = await renderNewSheet({
      instance: rexInstance,
      initialWorkspaceId: "rex:100.112.26.64/ws:1",
      workspaces: [
        {
          id: "rex:100.112.26.64/ws:1",
          number: 1,
          label: "remote-rex",
          cwd: "/srv/app",
          backend: "rex" as const,
          remoteMachines: ["100.112.26.64"],
        },
      ],
      backends: {
        mode: "auto",
        herdrCore: { enabled: true, available: true, version: "0.2.0", terminals: 1, error: null },
        rex: { enabled: true, available: true, version: "1.0.1", sessions: 1, error: null },
        tmux: { enabled: false, available: false, version: null, sessions: 0, error: null },
      },
    });
    const rexSubmit = collectElements(rexSheet.tree, (el) => el.type === Button && el.props?.kind === "primary")[0]!;
    expect(rexSubmit.props?.disabled).toBe(true);
    const rexAlert = collectElements(rexSheet.tree, (el) => el.type === "Text" && el.props?.accessibilityRole === "alert")[0]!;
    expect(rexAlert.props?.children).toContain("Rex (Experimental) panes cannot attach interactively in Paseo");
  });

  it("omits raw Markdown backticks from the folder hint text (QA-17)", async () => {
    const rendered = await renderNewSheet({ initialWorkspaceId: null });
    const flattenText = (node: unknown): string => {
      if (typeof node === "string" || typeof node === "number") return String(node);
      if (Array.isArray(node)) return node.map(flattenText).join("");
      if (node && typeof node === "object" && "props" in node) {
        return flattenText((node as ElementNode).props?.children);
      }
      return "";
    };
    const texts = collectElements(rendered.tree, (el) => el.type === "Text").map(flattenText);
    const hint = texts.find((t) => t.includes("expands on the daemon host"));
    expect(hint).toBe("The agent starts in a new pane in this folder. ~ expands on the daemon host.");
    expect(hint).not.toContain("`");
  });

  it("blocks Terminal creation on remote and local Rex with a clear alert while leaving remote herdr-core and tmux enabled (QA-17, #263)", async () => {
    const mixedWorkspaces = [
      { id: "rex:homelab/session:s1", number: 1, label: "remote-rex", cwd: "/srv/app", backend: "rex" as const, remoteMachines: ["homelab"] },
      { id: "rex:session:s2", number: 2, label: "local-rex", cwd: "/local/app", backend: "rex" as const, remoteMachines: [] },
      { id: "hc:homelab/ws:sp1", number: 3, label: "remote-hc", cwd: "/srv/hc", backend: "herdr-core" as const, remoteMachines: ["homelab"] },
      { id: "tmux:ws:$1", number: 4, label: "local-tmux", cwd: "/local/tmux", backend: "tmux" as const, remoteMachines: [] },
    ];
    const backends: BackendsHealth = {
      mode: "auto",
      herdrCore: { enabled: true, available: true, version: "0.2.0", terminals: 1, error: null },
      rex: { enabled: true, available: true, version: "1.0.0", sessions: 1, error: null },
      tmux: { enabled: true, available: true, version: "3.4", sessions: 1, error: null },
    };

    // 1. Remote Rex workspace -> defaults to Terminal, submit disabled with clear non-attachable alert.
    const remoteRex = await renderNewSheet({
      instance: createHookInstance(),
      initialWorkspaceId: "rex:homelab/session:s1",
      workspaces: mixedWorkspaces,
      backends,
    });
    const remoteRexBtn = collectElements(remoteRex.tree, (el) => el.type === Button && el.props?.kind === "primary")[0]!;
    expect(remoteRexBtn.props?.disabled).toBe(true);
    const remoteRexAlert = collectElements(remoteRex.tree, (el) => el.type === "Text" && el.props?.accessibilityRole === "alert")[0]!;
    expect(remoteRexAlert.props?.children).toContain("Rex (Experimental) panes cannot attach interactively in Paseo");

    // 2. Local Rex workspace + Terminal -> submit disabled with clear alert.
    const localRexInst = createHookInstance();
    const localRexFirst = await renderNewSheet({
      instance: localRexInst,
      initialWorkspaceId: "rex:session:s2",
      workspaces: mixedWorkspaces,
      backends,
    });
    const termChip = collectElements(localRexFirst.tree, (el) => el.type === Chip && el.props?.label === "Terminal")[0]!;
    (termChip.props!.onPress as () => void)();
    const localRex = await renderNewSheet({
      instance: localRexInst,
      initialWorkspaceId: "rex:session:s2",
      workspaces: mixedWorkspaces,
      backends,
    });
    const localRexBtn = collectElements(localRex.tree, (el) => el.type === Button && el.props?.kind === "primary")[0]!;
    expect(localRexBtn.props?.disabled).toBe(true);
    const localRexAlert = collectElements(localRex.tree, (el) => el.type === "Text" && el.props?.accessibilityRole === "alert")[0]!;
    expect(localRexAlert.props?.children).toContain("Rex (Experimental) panes cannot attach interactively in Paseo");

    // 3. Remote herdr-core workspace -> untouched: still opens here as a terminal ("Open terminal in remote-hc").
    const remoteHc = await renderNewSheet({
      instance: createHookInstance(),
      initialWorkspaceId: "hc:homelab/ws:sp1",
      workspaces: mixedWorkspaces,
      backends,
    });
    const remoteHcBtn = collectElements(remoteHc.tree, (el) => el.type === Button && el.props?.kind === "primary")[0]!;
    expect(remoteHcBtn.props?.disabled).toBe(false);
    expect(remoteHcBtn.props?.label).toBe("Open terminal");
    expect(footerText(remoteHc.tree)).toBe("New tab in remote-hc · herdr-core");
    const remoteHcTexts = collectElements(remoteHc.tree, (el) => el.type === "Text").map((el) => String(el.props?.children ?? ""));
    expect(remoteHcTexts).toContain("An empty pane, opened here as a terminal. Start anything you like in it.");

    // 4. Local tmux workspace + Terminal -> untouched ("Open terminal in local-tmux").
    const tmuxInst = createHookInstance();
    const tmuxFirst = await renderNewSheet({
      instance: tmuxInst,
      initialWorkspaceId: "tmux:ws:$1",
      workspaces: mixedWorkspaces,
      backends,
    });
    (collectElements(tmuxFirst.tree, (el) => el.type === Chip && el.props?.label === "Terminal")[0]!.props!.onPress as () => void)();
    const localTmux = await renderNewSheet({
      instance: tmuxInst,
      initialWorkspaceId: "tmux:ws:$1",
      workspaces: mixedWorkspaces,
      backends,
    });
    const tmuxBtn = collectElements(localTmux.tree, (el) => el.type === Button && el.props?.kind === "primary")[0]!;
    expect(tmuxBtn.props?.disabled).toBe(false);
    expect(tmuxBtn.props?.label).toBe("Open terminal");
    expect(footerText(localTmux.tree)).toBe("New tab in local-tmux · tmux");
  });
});
