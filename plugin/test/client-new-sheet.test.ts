import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LaunchAgentOption } from "../client/helpers.js";

let stateSlots: unknown[] = [];
let stateCursor = 0;

function resetHooks(): void {
  stateSlots = [];
  stateCursor = 0;
}

const mockToast = { show: vi.fn(), error: vi.fn() };
let mockCreateMutation: { isPending: boolean; error: unknown; mutate: ReturnType<typeof vi.fn> };
let capturedMutations: Array<Record<string, unknown>> = [];
let mockIsMutatingImpl: (filters?: Record<string, unknown>) => number;
const mockIsMutatingSpy = vi.fn((filters?: Record<string, unknown>) => mockIsMutatingImpl(filters));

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
  Text: "Text",
  View: "View",
}));

vi.mock("@getpaseo/plugin/client", () => ({
  usePaseo: () => ({}),
  useRpc: () => vi.fn(async () => ({})),
}));

const ModalContent = ({ children }: { children?: unknown }) => children;
const Modal = Object.assign(({ children }: { children?: unknown }) => children, { Content: ModalContent });
const TextInput = () => null;

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Modal,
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
    el.type === SheetSection ||
    el.type === TextInput
  ) {
    return el;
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
  { id: "hc:ws:1", number: 1, label: "main", cwd: "/repo", remoteMachines: [] as readonly string[] },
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

async function renderNewSheet(overrides: {
  open?: boolean;
  initialWorkspaceId?: string | null;
  workspaces?: typeof defaultWorkspaces;
  launchAgents?: readonly LaunchAgentOption[];
  navigation?: { openAgent: ReturnType<typeof vi.fn>; openWorkspace: ReturnType<typeof vi.fn> };
  onChanged?: ReturnType<typeof vi.fn>;
  onClose?: ReturnType<typeof vi.fn>;
} = {}) {
  stateCursor = 0;
  capturedMutations = [];
  const { NewSheet, NEW_SHEET_CREATE_MUTATION_KEY } = await loadNewSheetModule();
  const navigation = overrides.navigation ?? { openAgent: vi.fn(), openWorkspace: vi.fn() };
  const onChanged = overrides.onChanged ?? vi.fn();
  const onClose = overrides.onClose ?? vi.fn();
  const tree = expandSheet(
    NewSheet({
      open: overrides.open ?? true,
      initialWorkspaceId: overrides.initialWorkspaceId !== undefined ? overrides.initialWorkspaceId : "hc:ws:1",
      workspaces: overrides.workspaces ?? defaultWorkspaces,
      launchAgents: overrides.launchAgents ?? defaultLaunchAgents,
      onClose,
      theme,
      styles,
      navigation,
      onChanged,
    }),
  );
  return { tree, navigation, onChanged, onClose, mutationKey: NEW_SHEET_CREATE_MUTATION_KEY };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetHooks();
  mockCreateMutation = { isPending: false, error: null, mutate: vi.fn() };
  mockIsMutatingImpl = () => 0;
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
    expect(idleBtn?.props).toMatchObject({ label: "Start Claude Code in main", disabled: false });
    (idleBtn!.props!.onPress as () => void)();
    expect(mockCreateMutation.mutate).toHaveBeenCalledOnce();
  });

  it("preserves success path behavior for agent, workspace, and note results", async () => {
    const navigation = { openAgent: vi.fn(), openWorkspace: vi.fn() };
    const onChanged = vi.fn();
    const onClose = vi.fn();
    await renderNewSheet({ navigation, onChanged, onClose });

    const onSuccess = capturedMutations[0]!.onSuccess as (result: Record<string, unknown>) => void;

    onSuccess({ agentId: "ag-1", note: null });
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(navigation.openAgent).toHaveBeenCalledWith({ agentId: "ag-1" });

    onSuccess({ agentId: null, workspaceId: "ws-2", note: null });
    expect(onChanged).toHaveBeenCalledTimes(2);
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(navigation.openWorkspace).toHaveBeenCalledWith({ workspaceId: "ws-2" });

    onSuccess({ agentId: null, note: "Opened in external terminal" });
    expect(onChanged).toHaveBeenCalledTimes(3);
    expect(onClose).toHaveBeenCalledTimes(3);
    expect(mockToast.show).toHaveBeenCalledWith("Opened in external terminal", { variant: "info" });
  });
});
