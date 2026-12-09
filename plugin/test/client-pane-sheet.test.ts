import { beforeEach, describe, expect, it, vi } from "vitest";
import { companionNotice } from "../client/helpers.js";
import { overviewAgentSchema, type OverviewAgent } from "../shared/rpc.js";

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

const mockToast = { show: vi.fn(), error: vi.fn() };
let mockInstallCompanion: { isPending: boolean; mutate: ReturnType<typeof vi.fn> };
let mockRestartMutation: { isPending: boolean; error: unknown; mutate: ReturnType<typeof vi.fn> };
let mockArchiveMutation: { isPending: boolean; error: unknown; mutate: ReturnType<typeof vi.fn> };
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
  Text: "Text",
  View: "View",
}));

vi.mock("@getpaseo/plugin/client", () => ({
  usePaseo: () => ({ agents: { ref: () => ({ archive: vi.fn(async () => {}) }) } }),
  useRpc: () => vi.fn(async () => ({})),
}));

const ModalContent = ({ children }: { children?: unknown }) => children;
const Modal = Object.assign(({ children }: { children?: unknown }) => children, { Content: ModalContent });

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Modal,
  useToast: () => mockToast,
}));

vi.mock("@tanstack/react-query", () => ({
  useMutation: (options: Record<string, unknown>) => {
    capturedMutations.push(options);
    if (Array.isArray(options.mutationKey) && options.mutationKey[1] === "restart") {
      return mockRestartMutation;
    }
    return mockArchiveMutation;
  },
  useIsMutating: (filters?: Record<string, unknown>) => mockIsMutatingSpy(filters),
}));

vi.mock("../client/ui/hooks.js", () => ({
  useCopyText: () => vi.fn(),
  useInstallCompanion: () => mockInstallCompanion,
  useMarkPaneSeen: () => vi.fn(),
  useOpenAgent: () => ({ link: { isPending: false, error: null }, open: vi.fn() }),
  useOpenTerminal: () => ({ isPending: false, error: null, mutate: vi.fn() }),
}));

const Banner = () => null;
const Button = () => null;
const ErrorText = () => null;
const SheetSection = () => null;

vi.mock("../client/ui/primitives.js", () => ({ Banner, Button, ErrorText, SheetSection }));

interface ElementNode {
  type: unknown;
  props?: Record<string, unknown>;
}

/** Expand function components (Modal, Modal.Content, PaneSheetBody) while keeping stub primitives intact. */
function expandSheet(node: unknown): unknown {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(expandSheet);
  const el = node as ElementNode;
  if (!("type" in el)) return node;
  if (el.type === Banner || el.type === Button || el.type === ErrorText || el.type === SheetSection) {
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

function piAgent(id = "hc:t1", extra: Partial<OverviewAgent> = {}): OverviewAgent {
  return overviewAgentSchema.parse({
    terminalId: id,
    paneId: id,
    name: null,
    title: "Pi session",
    kind: "pi",
    harness: "Pi",
    provider: "mux-pi",
    status: "idle",
    cwd: "/repo",
    paseoAgentId: null,
    attachCommand: "hc attach t1",
    attach: null,
    inputReady: true,
    canRestart: true,
    paneNumber: 1,
    ...extra,
  });
}

function flatItem(agent: OverviewAgent) {
  return {
    agent,
    workspace: { id: "hc:ws:1", number: 1, label: "main", cwd: "/repo" },
    tab: { id: "hc:tab:1", number: 1, label: "t1" },
    tabPanes: 1,
  };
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

async function renderPaneSheet(props: {
  item: ReturnType<typeof flatItem> | null;
  companion?: ReturnType<typeof companionNotice>;
}) {
  stateCursor = 0;
  effectCursor = 0;
  pendingEffects = [];
  capturedMutations = [];
  // Computed specifier: tsconfig.json checks tests without JSX; Vitest resolves pane-sheet.tsx at runtime.
  const modPath = "../client/ui/pane-sheet.js";
  const { PaneSheet } = (await import(modPath)) as {
    PaneSheet: (p: Record<string, unknown>) => unknown;
  };
  const tree = expandSheet(
    PaneSheet({
      item: props.item,
      companion: props.companion ?? null,
      nowMs: 1_000_000,
      theme,
      styles,
      navigation: undefined,
      onChanged: vi.fn(),
      onClose: vi.fn(),
    }),
  );
  for (const idx of pendingEffects) effectSlots[idx]!.effect();
  return tree;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetHooks();
  mockInstallCompanion = { isPending: false, mutate: vi.fn() };
  mockRestartMutation = { isPending: false, error: null, mutate: vi.fn() };
  mockArchiveMutation = { isPending: false, error: null, mutate: vi.fn() };
  mockIsMutatingImpl = () => 0;
});

describe("PaneSheet restart error toast and re-entry guard", () => {
  it("tags restart mutation with per-terminal mutationKey and shows an error toast on failure", async () => {
    const item = flatItem(piAgent("hc:pane-42"));
    await renderPaneSheet({ item });

    const restartOptions = capturedMutations.find(
      (opts) => Array.isArray(opts.mutationKey) && opts.mutationKey[0] === "mux" && opts.mutationKey[1] === "restart",
    );
    expect(restartOptions).toBeDefined();
    expect(restartOptions!.mutationKey).toEqual(["mux", "restart", "hc:pane-42"]);
    expect(typeof restartOptions!.onError).toBe("function");

    (restartOptions!.onError as (err: unknown) => void)(new Error("A restart is already in progress for this agent."));
    expect(mockToast.error).toHaveBeenCalledOnce();
    expect(mockToast.error).toHaveBeenCalledWith("A restart is already in progress for this agent.");

    // The failed mutation's error is not repeated inline in the sheet.
    mockRestartMutation.error = new Error("A restart is already in progress for this agent.");
    const failedTree = await renderPaneSheet({ item });
    expect(collectElements(failedTree, (el) => el.type === ErrorText && el.props?.error != null)).toEqual([]);
  });

  it("blocks restart re-entry across sheet close/reopen when useIsMutating reports an in-flight restart", async () => {
    const item = flatItem(piAgent("hc:pane-99"));

    // Simulate reopening the sheet (fresh hook state, local restart.isPending === false) while a restart for this
    // terminalId is still in flight in TanStack Query's MutationCache.
    mockRestartMutation.isPending = false;
    mockIsMutatingImpl = (filters) => {
      const key = filters?.mutationKey;
      return Array.isArray(key) && key[0] === "mux" && key[1] === "restart" && key[2] === "hc:pane-99" ? 1 : 0;
    };

    const reopenedTree = await renderPaneSheet({ item });
    expect(mockIsMutatingSpy).toHaveBeenCalledWith({ mutationKey: ["mux", "restart", "hc:pane-99"] });

    const restartBtn = collectElements(reopenedTree, (el) => el.type === Button && el.props?.label === "Restarting…")[0];
    expect(restartBtn).toBeDefined();
    expect(restartBtn!.props?.disabled).toBe(true);

    // Pressing the disabled trigger does not open confirm or start a second restart.
    (restartBtn!.props!.onPress as () => void)();
    const afterPressTree = await renderPaneSheet({ item });
    expect(collectElements(afterPressTree, (el) => el.type === Banner && el.props?.tone === "danger")).toEqual([]);
    expect(mockRestartMutation.mutate).not.toHaveBeenCalled();

    // Now simulate starting a restart from the open sheet: confirm opens when idle, then becomes guarded while pending.
    resetHooks();
    mockIsMutatingImpl = () => 0;
    const idleTree = await renderPaneSheet({ item });
    const idleRestartBtn = collectElements(idleTree, (el) => el.type === Button && el.props?.label === "Restart agent")[0];
    expect(idleRestartBtn?.props?.disabled).toBe(false);
    (idleRestartBtn!.props!.onPress as () => void)();

    // Confirm banner open while in-flight -> destructive Restart button disabled & guarded against re-entry.
    mockRestartMutation.isPending = true;
    const pendingConfirmTree = await renderPaneSheet({ item });
    const confirmBanner = collectElements(pendingConfirmTree, (el) => el.type === Banner && el.props?.tone === "danger")[0];
    expect(confirmBanner).toBeDefined();
    const confirmButtons = collectElements(confirmBanner!.props?.action, (el) => el.type === Button);
    const confirmRestartBtn = confirmButtons.find((b) => b.props?.label === "Restarting…");
    expect(confirmRestartBtn?.props).toMatchObject({ kind: "destructive", disabled: true });
    (confirmRestartBtn!.props!.onPress as () => void)();
    expect(mockRestartMutation.mutate).not.toHaveBeenCalled();

    // When not pending, pressing confirm calls restart.mutate once.
    mockRestartMutation.isPending = false;
    const readyConfirmTree = await renderPaneSheet({ item });
    const readyButtons = collectElements(
      collectElements(readyConfirmTree, (el) => el.type === Banner && el.props?.tone === "danger")[0]!.props?.action,
      (el) => el.type === Button,
    );
    (readyButtons.find((b) => b.props?.label === "Restart")!.props!.onPress as () => void)();
    expect(mockRestartMutation.mutate).toHaveBeenCalledOnce();
  });
});

describe("PaneSheet companion Replace confirmation", () => {
  it("requires inline confirmation before replacing a foreign companion file and resets on cancel, success, or state change", async () => {
    const item = flatItem(piAgent("hc:t1"));
    const foreign = companionNotice({ state: "foreign", path: "/home/u/.pi/agent/extensions/paseo-mux-pi-input.ts" }, true, true);

    const initialTree = await renderPaneSheet({ item, companion: foreign });
    const warningBanner = collectElements(initialTree, (el) => el.type === Banner && el.props?.title === foreign!.title)[0];
    expect(warningBanner).toBeDefined();
    const triggerBtn = warningBanner!.props?.action as ElementNode | undefined;
    expect(triggerBtn?.props).toMatchObject({ kind: "destructive", label: "Replace file" });

    // First tap does not mutate; reveals inline danger confirmation banner.
    (triggerBtn!.props!.onPress as () => void)();
    expect(mockInstallCompanion.mutate).not.toHaveBeenCalled();

    const confirmTree = await renderPaneSheet({ item, companion: foreign });
    const warningWhileConfirming = collectElements(confirmTree, (el) => el.type === Banner && el.props?.title === foreign!.title)[0];
    expect(warningWhileConfirming?.props?.action).toBeUndefined();

    const confirmBanner = collectElements(confirmTree, (el) => el.type === Banner && el.props?.tone === "danger" && el.props?.title === "Replace existing file?")[0];
    expect(confirmBanner).toBeDefined();
    const confirmButtons = collectElements(confirmBanner!.props?.action, (el) => el.type === Button);
    const replaceBtn = confirmButtons.find((b) => b.props?.label === "Replace");
    const cancelBtn = confirmButtons.find((b) => b.props?.label === "Cancel");
    expect(replaceBtn?.props?.kind).toBe("destructive");
    expect(cancelBtn?.props?.kind).toBe("outline");

    // Cancel resets without mutating.
    (cancelBtn!.props!.onPress as () => void)();
    const afterCancelTree = await renderPaneSheet({ item, companion: foreign });
    expect(collectElements(afterCancelTree, (el) => el.type === Banner && el.props?.title === "Replace existing file?")).toEqual([]);
    expect(mockInstallCompanion.mutate).not.toHaveBeenCalled();

    // Open again -> pending state shows "Replacing…" and blocks press -> idle confirm calls mutate("replace", ...).
    const reopenTrigger = collectElements(afterCancelTree, (el) => el.type === Banner && el.props?.title === foreign!.title)[0]!.props!.action as ElementNode;
    (reopenTrigger.props!.onPress as () => void)();

    mockInstallCompanion.isPending = true;
    const pendingTree = await renderPaneSheet({ item, companion: foreign });
    const pendingBtns = collectElements(
      collectElements(pendingTree, (el) => el.type === Banner && el.props?.title === "Replace existing file?")[0]!.props?.action,
      (el) => el.type === Button,
    );
    const replacingBtn = pendingBtns.find((b) => b.props?.label === "Replacing…");
    expect(replacingBtn?.props).toMatchObject({ kind: "destructive", disabled: true });
    (replacingBtn!.props!.onPress as () => void)();
    expect(mockInstallCompanion.mutate).not.toHaveBeenCalled();

    mockInstallCompanion.isPending = false;
    const readyTree = await renderPaneSheet({ item, companion: foreign });
    const readyBtns = collectElements(
      collectElements(readyTree, (el) => el.type === Banner && el.props?.title === "Replace existing file?")[0]!.props?.action,
      (el) => el.type === Button,
    );
    (readyBtns.find((b) => b.props?.label === "Replace")!.props!.onPress as () => void)();
    expect(mockInstallCompanion.mutate).toHaveBeenCalledOnce();
    expect(mockInstallCompanion.mutate).toHaveBeenCalledWith("replace", expect.objectContaining({ onSuccess: expect.any(Function) }));

    // Completing replace resets confirm state.
    const mutateOpts = mockInstallCompanion.mutate.mock.calls[0]![1] as { onSuccess?: () => void };
    mutateOpts.onSuccess?.();
    const afterSuccessTree = await renderPaneSheet({ item, companion: foreign });
    expect(collectElements(afterSuccessTree, (el) => el.type === Banner && el.props?.title === "Replace existing file?")).toEqual([]);

    // Leaving foreign companion state also resets confirm state.
    const triggerAgain = collectElements(afterSuccessTree, (el) => el.type === Banner && el.props?.title === foreign!.title)[0]!.props!.action as ElementNode;
    (triggerAgain.props!.onPress as () => void)();
    await renderPaneSheet({ item, companion: null });
    const returnedForeignTree = await renderPaneSheet({ item, companion: foreign });
    expect(collectElements(returnedForeignTree, (el) => el.type === Banner && el.props?.title === "Replace existing file?")).toEqual([]);
  });

  it("keeps Install (missing) and Update (outdated) one-tap in PaneSheet", async () => {
    const item = flatItem(piAgent("hc:t1"));
    const path = "/home/u/.pi/agent/extensions/paseo-mux-pi-input.ts";
    for (const state of ["missing", "outdated"] as const) {
      mockInstallCompanion.mutate.mockClear();
      const notice = companionNotice({ state, path }, true, true)!;
      const tree = await renderPaneSheet({ item, companion: notice });
      const banner = collectElements(tree, (el) => el.type === Banner && el.props?.title === notice.title)[0];
      const actionBtn = banner!.props?.action as ElementNode;
      expect(actionBtn.props).toMatchObject({ kind: "primary", label: notice.actionLabel });
      (actionBtn.props!.onPress as () => void)();
      expect(mockInstallCompanion.mutate).toHaveBeenCalledOnce();
      expect(mockInstallCompanion.mutate).toHaveBeenCalledWith("install");
      expect(collectElements(tree, (el) => el.type === Banner && el.props?.title === "Replace existing file?")).toEqual([]);
    }
  });
});
