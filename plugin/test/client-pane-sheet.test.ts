import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  PASEO_MUX_INSTALL_COMMAND,
  type RemoteHostConnectionStatus,
} from "../client/helpers.js";
import { companionNotice } from "../client/helpers-companion.js";
import type { RemoteHostTargetState } from "../client/helpers-row-actions.js";
import { overviewAgentSchema, type OverviewAgent } from "../shared/rpc.js";
import { boundChats } from "./remote-fixtures.js";

type TestRemoteMachineStatus =
  | { readonly kind: "ready"; readonly serverId: string; readonly hostLabel: string; readonly target: RemoteHostTargetState & { readonly serverId: string } }
  | { readonly kind: "loading"; readonly serverId: string; readonly hostLabel: string }
  | { readonly kind: "offline"; readonly serverId: string; readonly hostLabel: string; readonly connectionStatus: RemoteHostConnectionStatus }
  | { readonly kind: "missing-plugin"; readonly serverId: string; readonly hostLabel: string }
  | { readonly kind: "no-backend"; readonly serverId: string; readonly hostLabel: string; readonly reason: string | null }
  | { readonly kind: "ambiguous" }
  | { readonly kind: "unmatched" }
  | { readonly kind: "query-error"; readonly serverId: string; readonly hostLabel: string; readonly error: string };

interface TestRemoteHostsState {
  readonly supported: boolean;
  readonly currentServerId: string | null;
  readonly byMachine: ReadonlyMap<string, TestRemoteMachineStatus>;
  readonly refreshRemote: (serverId?: string) => void;
  readonly markMissingPlugin: (serverId: string) => void;
  readonly recordOptimisticBind: (serverId: string, localTerminalId: string, remoteAgentId: string, harness: string) => void;
  readonly availableHosts?: readonly { readonly serverId: string; readonly label: string; readonly status: RemoteHostConnectionStatus }[];
  readonly aliases?: Readonly<Record<string, string>>;
  readonly canEditAliases?: boolean;
  readonly savingAliases?: boolean;
  readonly aliasSaveError?: string | null;
  readonly setAlias?: (machine: string, serverId: string) => Promise<boolean>;
  readonly removeAlias?: (machine: string) => Promise<boolean>;
}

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

/** `performance.now()` as the tests see it. */
let clock = 0;
/** Lets the time pass during which a confirming button that just appeared ignores presses. */
function waitOutTapGuard(): void {
  clock += 500;
}

function resetHooks(): void {
  stateSlots = [];
  stateCursor = 0;
  effectSlots = [];
  effectCursor = 0;
  pendingEffects = [];
}

const mockToast = { show: vi.fn(), error: vi.fn() };
const mockArchiveAgent = vi.fn(async () => {});
const mockCreateAgent = vi.fn(async (_opts?: Record<string, unknown>) => ({ id: "agent-rebound-1" }));
const mockOpenWorkspace = vi.fn(async (_cwd?: string) => ({ agents: { create: mockCreateAgent } }));
const mockCloseRpc = vi.fn(async (_input?: Record<string, unknown>) => ({ closed: true as const, archived: [] as string[], archiveFailures: [] as Array<{ id: string; error: string }> }));
let mockInstallCompanion: { isPending: boolean; mutate: ReturnType<typeof vi.fn> };
let mockRestartMutation: { isPending: boolean; error: unknown; mutate: ReturnType<typeof vi.fn> };
let mockCloseMutation: { isPending: boolean; error: unknown; mutate: ReturnType<typeof vi.fn> };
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
    useRef: <T,>(init: T) => {
      const idx = stateCursor++;
      if (!(idx in stateSlots)) stateSlots[idx] = { current: init };
      return stateSlots[idx] as { current: T };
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
    OS: "web",
    select: <T,>(spec: { web?: T; default?: T }) => spec.web ?? spec.default,
  },
  Pressable: "Pressable",
  Text: "Text",
  View: "View",
}));

vi.mock("@getpaseo/plugin/client", () => ({
  usePaseo: () => ({
    agents: { ref: () => ({ archive: mockArchiveAgent }) },
    workspaces: { open: mockOpenWorkspace },
  }),
  useRpc: (rpc?: { name?: string }) => (rpc?.name === "mux.pane.close" ? mockCloseRpc : vi.fn(async () => ({}))),
}));

const ModalContent = ({ children }: { children?: unknown }) => children;
let lastModalProps: Record<string, unknown> | null = null;
const Modal = Object.assign((props: Record<string, unknown>) => {
  lastModalProps = props;
  return props.children;
}, { Content: ModalContent });

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
  Modal,
  useToast: () => mockToast,
}));

vi.mock("@tanstack/react-query", () => ({
  useMutation: (options: Record<string, unknown>) => {
    capturedMutations.push(options);
    if (Array.isArray(options.mutationKey) && options.mutationKey[1] === "restart") {
      return mockRestartMutation;
    }
    if (Array.isArray(options.mutationKey) && options.mutationKey[1] === "close") {
      return mockCloseMutation;
    }
    return mockArchiveMutation;
  },
  useIsMutating: (filters?: Record<string, unknown>) => mockIsMutatingSpy(filters),
}));

const mockCopyText = vi.fn();
const mockOpenAgent = { link: { isPending: false, error: null as unknown }, open: vi.fn() };
const useOpenAgentSpy = vi.fn((..._args: unknown[]) => mockOpenAgent);
let mockOpenAgentInFlight = false;
const useOpenAgentInFlightSpy = vi.fn((_terminalId: string) => mockOpenAgentInFlight);

vi.mock("../client/ui/hooks.js", () => ({
  useCopyText: () => mockCopyText,
  useInstallCompanion: () => mockInstallCompanion,
  useMarkPaneSeen: () => vi.fn(),
  useOpenAgent: (...args: unknown[]) => useOpenAgentSpy(...args),
  useOpenAgentInFlight: (terminalId: string) => useOpenAgentInFlightSpy(terminalId),
  useOpenTerminal: () => ({ isPending: false, error: null, mutate: vi.fn() }),
}));

const BackendIcon = () => null;
const Badge = () => null;
const Banner = () => null;
const Button = () => null;
const ErrorText = () => null;
const HarnessBadge = () => null;
const HostBadge = () => null;
const SheetSection = () => null;

vi.mock("../client/ui/primitives.js", () => ({
  BackendIcon,
  Badge,
  Banner,
  Button,
  ErrorText,
  HarnessBadge,
  HostBadge,
  SheetSection,
}));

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
  if (
    el.type === BackendIcon ||
    el.type === Badge ||
    el.type === Banner ||
    el.type === Button ||
    el.type === ErrorText ||
    el.type === HarnessBadge ||
    el.type === HostBadge ||
    el.type === SheetSection
  ) {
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

function textContent(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textContent).join("");
  if (node && typeof node === "object" && "props" in node) {
    return textContent((node as ElementNode).props?.children);
  }
  return "";
}

/** The pane sheet's in-place close / restart confirmations: an alert card, found by its title. */
function confirmCards(tree: unknown, title: string): ElementNode[] {
  return collectElements(
    tree,
    (el) =>
      el.type === "View" &&
      el.props?.accessibilityRole === "alert" &&
      collectElements(el, (child) => child.type === "Text" && textContent(child) === title).length > 0,
  );
}

const buttonLabels = (node: unknown): unknown[] => collectElements(node, (el) => el.type === Button).map((b) => b.props?.label);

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
    surface0: "#181B1A",
    surface1: "#1E2120",
    surface2: "#272A29",
    border: "#252B2A",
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
  remoteHosts?: TestRemoteHostsState | null;
  compact?: boolean;
  stale?: boolean;
  staleReason?: string | null;
  navigation?: Record<string, unknown>;
  styles?: Record<string, unknown>;
  onChanged?: ReturnType<typeof vi.fn>;
  onClose?: ReturnType<typeof vi.fn>;
}) {
  stateCursor = 0;
  effectCursor = 0;
  pendingEffects = [];
  capturedMutations = [];
  lastModalProps = null;
  // Computed specifier: tsconfig.json checks tests without JSX; Vitest resolves pane-sheet.tsx at runtime.
  const modPath = "../client/ui/pane-sheet.js";
  const { PaneSheet } = (await import(modPath)) as {
    PaneSheet: (p: Record<string, unknown>) => unknown;
  };
  const tree = expandSheet(
    PaneSheet({
      item: props.item,
      companion: props.companion ?? null,
      ...("remoteHosts" in props ? { remoteHosts: props.remoteHosts } : {}),
      ...(props.compact !== undefined ? { compact: props.compact } : {}),
      ...(props.stale !== undefined ? { stale: props.stale } : {}),
      ...(props.staleReason !== undefined ? { staleReason: props.staleReason } : {}),
      skewMs: 0,
      nowMs: 1_000_000,
      theme,
      styles: props.styles ?? styles,
      navigation: props.navigation,
      onChanged: props.onChanged ?? vi.fn(),
      onClose: props.onClose ?? vi.fn(),
    }),
  );
  for (const idx of pendingEffects) effectSlots[idx]!.effect();
  return tree;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetHooks();
  clock = 1_000;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  mockInstallCompanion = { isPending: false, mutate: vi.fn() };
  mockRestartMutation = { isPending: false, error: null, mutate: vi.fn() };
  mockCloseMutation = { isPending: false, error: null, mutate: vi.fn() };
  mockArchiveMutation = { isPending: false, error: null, mutate: vi.fn() };
  mockOpenAgent.link.isPending = false;
  mockOpenAgent.link.error = null;
  mockOpenAgentInFlight = false;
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
    expect(confirmCards(afterPressTree, "Restart Pi session?")).toEqual([]);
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
    const confirmCard = confirmCards(pendingConfirmTree, "Restart Pi session?")[0];
    expect(confirmCard).toBeDefined();
    const confirmButtons = collectElements(confirmCard, (el) => el.type === Button);
    const confirmRestartBtn = confirmButtons.find((b) => b.props?.label === "Restarting…");
    expect(confirmRestartBtn?.props).toMatchObject({ kind: "destructive", disabled: true });
    waitOutTapGuard();
    (confirmRestartBtn!.props!.onPress as () => void)();
    expect(mockRestartMutation.mutate).not.toHaveBeenCalled();

    // When not pending, pressing confirm calls restart.mutate once.
    mockRestartMutation.isPending = false;
    const readyConfirmTree = await renderPaneSheet({ item });
    const readyButtons = collectElements(confirmCards(readyConfirmTree, "Restart Pi session?")[0], (el) => el.type === Button);
    (readyButtons.find((b) => b.props?.label === "Restart")!.props!.onPress as () => void)();
    expect(mockRestartMutation.mutate).toHaveBeenCalledOnce();
  });

  it("rebinds and opens the restarted chat using the pre-restart snapshot even if an overview poll sees a transient plain shell", async () => {
    const boundAgent = piAgent("tmux:%9", {
      paseoAgentId: "agent-old-1",
      provider: "mux-pi",
      cwd: "/tmp/proj",
      title: "Bound Agent",
    });
    const navigation = { openAgent: vi.fn(), openWorkspace: vi.fn() };
    const onChanged = vi.fn();
    const onClose = vi.fn();
    await renderPaneSheet({ item: flatItem(boundAgent), navigation, onChanged, onClose });

    // Trigger Restart so `restart.mutate({ agent, label })` captures the pre-restart bound agent snapshot.
    const restartBtn = collectElements(
      await renderPaneSheet({ item: flatItem(boundAgent), navigation, onChanged, onClose }),
      (el) => el.type === Button && el.props?.label === "Restart agent",
    )[0]!;
    (restartBtn.props!.onPress as () => void)();
    const confirmTree = await renderPaneSheet({ item: flatItem(boundAgent), navigation, onChanged, onClose });
    const confirmBtn = collectElements(confirmTree, (el) => el.type === Button).find(
      (b) => b.props?.label === "Restart",
    )!;
    waitOutTapGuard();
    (confirmBtn.props!.onPress as () => void)();
    expect(mockRestartMutation.mutate).toHaveBeenCalledOnce();
    const capturedTarget = mockRestartMutation.mutate.mock.calls[0]![0];

    // Simulate an overview poll landing mid-restart when the pane is momentarily at its plain shell (`paseoAgentId: null`).
    const transientShell = piAgent("tmux:%9", {
      plain: true,
      kind: null,
      provider: null,
      paseoAgentId: null,
      canRestart: false,
    });
    capturedMutations.length = 0;
    await renderPaneSheet({ item: flatItem(transientShell), navigation, onChanged, onClose });
    const latestRestartOptions = capturedMutations.find(
      (opts) => Array.isArray(opts.mutationKey) && opts.mutationKey[0] === "mux" && opts.mutationKey[1] === "restart",
    )!;

    mockArchiveAgent.mockClear();
    mockCreateAgent.mockClear();
    mockOpenWorkspace.mockClear();
    await (latestRestartOptions.onSuccess as (result: unknown, target: unknown) => Promise<void>)(
      { pid: 99999 },
      capturedTarget,
    );
    expect(mockOpenWorkspace).toHaveBeenCalledWith("/tmp/proj");
    expect(mockCreateAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Bound Agent",
      }),
    );
    expect(mockArchiveAgent).toHaveBeenCalledOnce();
    expect(navigation.openAgent).toHaveBeenCalledWith({ agentId: "agent-rebound-1" });
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("PaneSheet open-chat re-entry guard and error surface", () => {
  const navigation = { openAgent: vi.fn(), openWorkspace: vi.fn() };

  it("shows Opening… and disables the actions while an attach for this pane runs in another instance", async () => {
    const item = flatItem(piAgent("hc:t7"));
    const idleTree = await renderPaneSheet({ item, navigation, compact: true });
    expect(useOpenAgentInFlightSpy).toHaveBeenCalledWith("hc:t7");
    const idleOpen = collectElements(idleTree, (el) => el.type === Button && el.props?.kind === "primary")[0];
    expect(idleOpen?.props).toMatchObject({ label: "Attach a chat", disabled: false });

    // Reopened sheet: this instance's link.isPending is false, but the row (or the closed sheet) is still attaching.
    resetHooks();
    mockOpenAgentInFlight = true;
    const reopenedTree = await renderPaneSheet({ item, navigation, compact: true });
    const opening = collectElements(reopenedTree, (el) => el.type === Button && el.props?.kind === "primary")[0];
    expect(opening?.props).toMatchObject({ label: "Opening…", disabled: true });
    const restartBtn = collectElements(reopenedTree, (el) => el.type === Button && el.props?.label === "Restart agent")[0];
    expect(restartBtn?.props?.disabled).toBe(true);
  });

  it("leaves a failed open to useOpenAgent's toast instead of repeating it inline", async () => {
    mockOpenAgent.link.error = new Error("attach failed");
    const tree = await renderPaneSheet({ item: flatItem(piAgent("hc:t8")), navigation });
    expect(collectElements(tree, (el) => el.type === ErrorText && el.props?.error != null)).toEqual([]);
  });
});

describe("PaneSheet companion notice, Replace confirmation, and auto-reload", () => {
  it("requires inline confirmation before replacing a foreign companion file and resets on cancel, success, or state change", async () => {
    const item = flatItem(piAgent("hc:t1"));
    const foreign = companionNotice({ state: "foreign", path: "/home/u/.pi/agent/extensions/paseo-mux-pi-input.ts" }, true, true);

    const initialTree = await renderPaneSheet({ item, companion: foreign });
    expect(collectElements(initialTree, (el) => el.type === Banner && el.props?.tone === "warning")).toEqual([]);
    expect(textContent(initialTree)).toContain("Companion path occupied");
    expect(textContent(initialTree)).toContain("~/.pi/agent/extensions/paseo-mux-pi-input.ts");
    const triggerBtn = collectElements(initialTree, (el) => el.type === Button && el.props?.label === "Replace")[0];
    expect(triggerBtn?.props).toMatchObject({ kind: "destructive", label: "Replace", accessibilityLabel: "Replace file" });

    // First tap does not mutate; reveals inline danger confirmation banner and hides the inline trigger.
    (triggerBtn!.props!.onPress as () => void)();
    expect(mockInstallCompanion.mutate).not.toHaveBeenCalled();

    const confirmTree = await renderPaneSheet({ item, companion: foreign });
    const confirmBanner = collectElements(confirmTree, (el) => el.type === Banner && el.props?.tone === "danger" && el.props?.title === "Replace existing file?")[0];
    expect(confirmBanner).toBeDefined();
    expect(collectElements(confirmTree, (el) => el.type === Button && el.props?.accessibilityLabel === "Replace file")).toEqual([]);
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

    // Open again -> pending state shows "Replacing…" and blocks press -> idle confirm calls mutate({ action: "replace", target }, ...).
    const reopenTrigger = collectElements(afterCancelTree, (el) => el.type === Button && el.props?.accessibilityLabel === "Replace file")[0]!;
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
    expect(mockInstallCompanion.mutate).toHaveBeenCalledWith(
      { action: "replace", target: { terminalId: "hc:t1", paneId: "hc:t1" } },
      expect.objectContaining({ onSuccess: expect.any(Function) }),
    );

    // Completing replace resets confirm state.
    const mutateOpts = mockInstallCompanion.mutate.mock.calls[0]![1] as { onSuccess?: () => void };
    mutateOpts.onSuccess?.();
    const afterSuccessTree = await renderPaneSheet({ item, companion: foreign });
    expect(collectElements(afterSuccessTree, (el) => el.type === Banner && el.props?.title === "Replace existing file?")).toEqual([]);

    // Leaving foreign companion state also resets confirm state.
    const triggerAgain = collectElements(afterSuccessTree, (el) => el.type === Button && el.props?.accessibilityLabel === "Replace file")[0]!;
    (triggerAgain.props!.onPress as () => void)();
    await renderPaneSheet({ item, companion: null });
    const returnedForeignTree = await renderPaneSheet({ item, companion: foreign });
    expect(collectElements(returnedForeignTree, (el) => el.type === Banner && el.props?.title === "Replace existing file?")).toEqual([]);
  });

  it("keeps Install (missing) and Update (outdated) one-tap as secondary buttons targeting the pane, without duplicate warning banners", async () => {
    const item = flatItem(piAgent("hc:t1", { inputMode: "degraded", inputReady: false }));
    const path = "/home/u/.pi/agent/extensions/paseo-mux-pi-input.ts";
    for (const [state, expectedLabel] of [["missing", "Install"], ["outdated", "Update"]] as const) {
      mockInstallCompanion.mutate.mockClear();
      const notice = companionNotice({ state, path }, true, true)!;
      const tree = await renderPaneSheet({ item, companion: notice });
      // No heavy warning Banners and no misleading "Restart to enable companion" before install completes.
      expect(collectElements(tree, (el) => el.type === Banner && el.props?.tone === "warning")).toEqual([]);
      expect(collectElements(tree, (el) => el.type === Button && el.props?.label === "Restart to enable companion")).toEqual([]);
      expect(collectElements(tree, (el) => el.type === Button && el.props?.label === "Restart agent")).toHaveLength(1);
      expect(textContent(tree)).toContain("~/.pi/agent/extensions/paseo-mux-pi-input.ts");

      const actionBtn = collectElements(tree, (el) => el.type === Button && el.props?.label === expectedLabel)[0];
      expect(actionBtn?.props).toMatchObject({ kind: "secondary", label: expectedLabel, accessibilityLabel: notice.actionLabel });
      (actionBtn!.props!.onPress as () => void)();
      expect(mockInstallCompanion.mutate).toHaveBeenCalledOnce();
      expect(mockInstallCompanion.mutate).toHaveBeenCalledWith({
        action: "install",
        target: { terminalId: "hc:t1", paneId: "hc:t1" },
      });
      expect(collectElements(tree, (el) => el.type === Banner && el.props?.title === "Replace existing file?")).toEqual([]);
    }
  });

  it("offers one-tap Reload and Restart to enable companion when the companion is installed but not yet active on an idle local Pi pane", async () => {
    const idleItem = flatItem(piAgent("hc:t2", { status: "idle", inputMode: "degraded", inputReady: false }));
    const idleTree = await renderPaneSheet({ item: idleItem, companion: null });
    expect(collectElements(idleTree, (el) => el.type === Banner && el.props?.tone === "warning")).toEqual([]);
    expect(textContent(idleTree)).toContain("Fallback input");
    expect(collectElements(idleTree, (el) => el.type === Button && el.props?.label === "Restart to enable companion")).toHaveLength(1);

    const reloadBtn = collectElements(idleTree, (el) => el.type === Button && el.props?.label === "Reload")[0];
    expect(reloadBtn?.props).toMatchObject({ kind: "secondary", label: "Reload" });
    (reloadBtn!.props!.onPress as () => void)();
    expect(mockInstallCompanion.mutate).toHaveBeenCalledOnce();
    expect(mockInstallCompanion.mutate).toHaveBeenCalledWith({
      action: "reload",
      target: { terminalId: "hc:t2", paneId: "hc:t2" },
    });

    // While working, hides the Reload button so it doesn't interrupt an active turn.
    resetHooks();
    const busyItem = flatItem(piAgent("hc:t2", { status: "working", inputMode: "degraded", inputReady: false }));
    const busyTree = await renderPaneSheet({ item: busyItem, companion: null });
    expect(collectElements(busyTree, (el) => el.type === Button && el.props?.label === "Reload")).toEqual([]);
  });
});

function makeRemoteHosts(
  byMachine: ReadonlyMap<string, TestRemoteMachineStatus>,
  supported = true,
): TestRemoteHostsState {
  return {
    supported,
    currentServerId: "srv_local",
    byMachine,
    refreshRemote: vi.fn(),
    markMissingPlugin: vi.fn(),
    recordOptimisticBind: vi.fn(),
  };
}

describe("PaneSheet cross-host herdr-core banners and degradation hints", () => {
  const nav = { openAgent: vi.fn(), openWorkspace: vi.fn() };

  it("hides the remote setup card for ready hosts and for all plain remote shells, omits desktop redundant launch buttons, and keeps compact launch buttons + remote Close pane", async () => {
    const remoteItem = flatItem(
      piAgent("hc:homelab/t3", {
        attach: { command: "hc", args: ["attach", "homelab/t3"] },
        attachCommand: "",
        cwd: "/home/yue/repo/quipu",
      }),
    );

    const boundHosts = makeRemoteHosts(
      new Map([
        [
          "homelab",
          {
            kind: "ready",
            serverId: "srv_homelab",
            hostLabel: "homelab",
            target: {
              serverId: "srv_homelab",
              muxCapable: true,
              muxProviders: new Set(["mux-pi"]),
              boundAgents: boundChats([["hc:t3", "remote-agent-1"]]),
            },
          },
        ],
      ]),
    );
    // Desktop hides Open chat / Open in terminal (already inline on the row) and keeps Close pane.
    const desktopBoundTree = await renderPaneSheet({ item: remoteItem, remoteHosts: boundHosts, navigation: nav, compact: false });
    expect(useOpenAgentSpy).toHaveBeenCalledWith(nav, expect.any(Function), boundHosts);
    expect(collectElements(desktopBoundTree, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")).toEqual([]);
    expect(textContent(desktopBoundTree)).not.toContain(PASEO_MUX_INSTALL_COMMAND);
    expect(collectElements(desktopBoundTree, (el) => el.type === Button).map((b) => [b.props?.label, b.props?.kind])).toEqual([
      ["Close pane", "outline"],
    ]);
    // Modal receives real HarnessBadge icon for agents.
    expect((lastModalProps?.icon as ElementNode | undefined)?.type).toBe(HarnessBadge);

    // Compact mobile viewports keep Open chat & Open in terminal inside PaneSheet.
    resetHooks();
    const compactBoundTree = await renderPaneSheet({ item: remoteItem, remoteHosts: boundHosts, navigation: nav, compact: true });
    expect(collectElements(compactBoundTree, (el) => el.type === Button).map((b) => [b.props?.label, b.props?.kind])).toEqual([
      ["Open chat", "primary"],
      ["Open in terminal", "secondary"],
      ["Close pane", "outline"],
    ]);

    const unboundHosts = makeRemoteHosts(
      new Map([
        [
          "homelab",
          {
            kind: "ready",
            serverId: "srv_homelab",
            hostLabel: "homelab",
            target: {
              serverId: "srv_homelab",
              muxCapable: true,
              muxProviders: new Set(["mux-pi"]),
              boundAgents: boundChats([]),
            },
          },
        ],
      ]),
    );
    resetHooks();
    const unboundTree = await renderPaneSheet({ item: remoteItem, remoteHosts: unboundHosts, navigation: nav, compact: true });
    expect(collectElements(unboundTree, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")).toEqual([]);
    expect(collectElements(unboundTree, (el) => el.type === Button).map((b) => [b.props?.label, b.props?.kind])).toEqual([
      ["Attach a chat", "primary"],
      ["Open in terminal", "secondary"],
      ["Close pane", "outline"],
    ]);

    // Plain shell on an UNMATCHED remote machine NEVER shows the remote pairing card (shells never attach chats).
    const plainShellItem = flatItem(
      piAgent("hc:homelab/t5", {
        plain: true,
        isShell: true,
        program: "bash",
        kind: null,
        harness: null,
        provider: null,
        attach: { command: "hc", args: ["attach", "homelab/t5"] },
        attachCommand: "",
      }),
    );
    const unmatchedHosts = makeRemoteHosts(new Map([["homelab", { kind: "unmatched" }]]));
    resetHooks();
    const plainDesktopTree = await renderPaneSheet({ item: plainShellItem, remoteHosts: unmatchedHosts, navigation: nav, compact: false });
    expect(collectElements(plainDesktopTree, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")).toEqual([]);
    expect(textContent(plainDesktopTree)).not.toContain(PASEO_MUX_INSTALL_COMMAND);
    expect(collectElements(plainDesktopTree, (el) => el.type === Button).map((b) => [b.props?.label, b.props?.kind])).toEqual([
      ["Close pane", "outline"],
    ]);
    // A plain row's badge draws the terminal glyph (or its program's icon).
    expect((lastModalProps?.icon as ElementNode | undefined)?.type).toBe(HarnessBadge);

    resetHooks();
    const plainCompactTree = await renderPaneSheet({ item: plainShellItem, remoteHosts: unmatchedHosts, navigation: nav, compact: true });
    expect(collectElements(plainCompactTree, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")).toEqual([]);
    expect(collectElements(plainCompactTree, (el) => el.type === Button).map((b) => [b.props?.label, b.props?.kind])).toEqual([
      ["Open in terminal", "primary"],
      ["Close pane", "outline"],
    ]);
  });

  it("explains why a chat cannot be attached on a cross-host ready machine when provider is missing on target or cwd is null", async () => {
    const olderTargetHosts = makeRemoteHosts(
      new Map([
        [
          "homelab",
          {
            kind: "ready",
            serverId: "srv_homelab",
            hostLabel: "homelab-box",
            target: {
              serverId: "srv_homelab",
              muxCapable: true,
              muxProviders: new Set(["mux-claude", "mux-pi"]),
              boundAgents: boundChats([]),
            },
          },
        ],
      ]),
    );

    // 1. Target host has paseo-mux installed, but an older version that doesn't register mux-codex yet -> show update command.
    const unsupportedProviderItem = flatItem(
      piAgent("hc:homelab/t8", {
        kind: "codex",
        harness: "Codex",
        provider: "mux-codex",
        attach: { command: "hc", args: ["attach", "homelab/t8"] },
        attachCommand: "",
        cwd: "/home/yue/repo/quipu",
      }),
    );
    const unsupportedTree = await renderPaneSheet({ item: unsupportedProviderItem, remoteHosts: olderTargetHosts, navigation: nav, compact: true });
    const unsupportedCard = collectElements(unsupportedTree, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")[0];
    expect(unsupportedCard).toBeDefined();
    expect(textContent(unsupportedCard)).toContain("Paseo host homelab-box does not register mux-codex yet");
    expect(textContent(unsupportedCard)).toContain(PASEO_MUX_INSTALL_COMMAND);
    expect(collectElements(unsupportedCard, (el) => el.type === Button && el.props?.accessibilityLabel === "Copy setup command")).toHaveLength(1);
    expect(
      collectElements(unsupportedTree, (el) => el.type === Button && el.props?.accessibilityLabel !== "Copy setup command").map((b) => [
        b.props?.label,
        b.props?.kind,
      ]),
    ).toEqual([["Open in terminal", "primary"], ["Close pane", "outline"]]);

    // 2. Target host registers the provider, but the remote pane has cwd: null -> explain missing working folder without install command.
    resetHooks();
    const noCwdItem = flatItem(
      piAgent("hc:homelab/t9", {
        cwd: null,
        attach: { command: "hc", args: ["attach", "homelab/t9"] },
        attachCommand: "",
      }),
    );
    const noCwdTree = await renderPaneSheet({ item: noCwdItem, remoteHosts: olderTargetHosts, navigation: nav, compact: true });
    const noCwdCard = collectElements(noCwdTree, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")[0];
    expect(noCwdCard).toBeDefined();
    expect(textContent(noCwdCard)).toContain("no working folder path");
    expect(textContent(noCwdCard)).not.toContain(PASEO_MUX_INSTALL_COMMAND);
    expect(collectElements(noCwdCard, (el) => el.type === Button && el.props?.accessibilityLabel === "Copy setup command")).toEqual([]);
    expect(collectElements(noCwdTree, (el) => el.type === Button).map((b) => [b.props?.label, b.props?.kind])).toEqual([
      ["Open in terminal", "primary"],
      ["Close pane", "outline"],
    ]);
  });

  it("renders distinct hints for offline, missing-plugin, no-backend, ambiguous, query-error, loading, and unmatched remote agents", async () => {
    const remoteItem = flatItem(
      piAgent("hc:homelab/t3", {
        attach: { command: "hc", args: ["attach", "homelab/t3"] },
        attachCommand: "",
        cwd: "/home/yue/repo/quipu",
      }),
    );

    const cases: Array<{
      name: string;
      status: TestRemoteMachineStatus;
      expectedSnippet: string;
      expectCopyCommand: boolean;
      absentSnippet?: string;
    }> = [
      {
        name: "offline",
        status: { kind: "offline", serverId: "srv_homelab", hostLabel: "homelab-box", connectionStatus: "offline" },
        expectedSnippet: "Paseo host homelab-box is offline",
        expectCopyCommand: false,
      },
      {
        name: "missing-plugin",
        status: { kind: "missing-plugin", serverId: "srv_homelab", hostLabel: "homelab-box" },
        expectedSnippet: "paseo-mux is not installed",
        expectCopyCommand: true,
      },
      {
        name: "no-backend with a reason",
        status: { kind: "no-backend", serverId: "srv_homelab", hostLabel: "homelab-box", reason: "No terminal backend is reachable" },
        expectedSnippet:
          "paseo-mux on Paseo host homelab-box has no terminal backend available (No terminal backend is reachable). Make tmux, herdr-core or Rex (Experimental) reachable there to open or attach chats here.",
        expectCopyCommand: false,
        absentSnippet: "not installed",
      },
      {
        name: "no-backend without a reason",
        status: { kind: "no-backend", serverId: "srv_homelab", hostLabel: "homelab-box", reason: null },
        expectedSnippet: "paseo-mux on Paseo host homelab-box has no terminal backend available. Make tmux",
        expectCopyCommand: false,
        absentSnippet: "not installed",
      },
      {
        name: "ambiguous",
        status: { kind: "ambiguous" },
        expectedSnippet: "Multiple Paseo hosts match homelab",
        expectCopyCommand: false,
      },
      {
        name: "query-error",
        status: { kind: "query-error", serverId: "srv_homelab", hostLabel: "homelab-box", error: "daemon timeout" },
        expectedSnippet: "Couldn't load chats from Paseo host homelab-box (daemon timeout)",
        expectCopyCommand: false,
      },
      {
        name: "loading",
        status: { kind: "loading", serverId: "srv_homelab", hostLabel: "homelab-box" },
        expectedSnippet: "Checking Paseo host homelab-box",
        expectCopyCommand: false,
      },
      {
        name: "unmatched",
        status: { kind: "unmatched" },
        expectedSnippet: "No online Paseo host matched homelab. Map it to a connected host, or install Paseo and paseo-mux on homelab.",
        expectCopyCommand: true,
      },
    ];

    for (const c of cases) {
      resetHooks();
      mockCopyText.mockClear();
      const hosts = makeRemoteHosts(new Map([["homelab", c.status]]));
      const tree = await renderPaneSheet({ item: remoteItem, remoteHosts: hosts, navigation: nav, compact: true });
      const card = collectElements(tree, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")[0];
      expect(card, c.name).toBeDefined();
      const cardText = textContent(card);
      expect(cardText, c.name).toContain(c.expectedSnippet);
      expect(cardText.includes(PASEO_MUX_INSTALL_COMMAND), c.name).toBe(c.expectCopyCommand);
      if (c.absentSnippet) expect(cardText, c.name).not.toContain(c.absentSnippet);

      const copyBtns = collectElements(card, (el) => el.type === Button && el.props?.accessibilityLabel === "Copy setup command");
      expect(copyBtns.length, c.name).toBe(c.expectCopyCommand ? 1 : 0);
      if (c.expectCopyCommand) {
        (copyBtns[0]!.props!.onPress as () => void)();
        expect(mockCopyText).toHaveBeenCalledWith(PASEO_MUX_INSTALL_COMMAND);
      }

      const actionButtons = collectElements(tree, (el) => el.type === Button && el.props?.accessibilityLabel !== "Copy setup command");
      expect(actionButtons.map((b) => [b.props?.label, b.props?.kind]), c.name).toEqual([
        ["Open in terminal", "primary"],
        ["Close pane", "outline"],
      ]);
    }
  });

  it("never promises a terminal for remote Rex panes (no attach) across all remote host states", async () => {
    const rexItem = (cwd: string | null = "/home/yue/repo/quipu", provider = "mux-pi") =>
      flatItem(piAgent("rex:homelab/block:b-9", { backend: "rex", attach: null, attachCommand: "", cwd, provider }));
    const readyTarget: TestRemoteMachineStatus = {
      kind: "ready",
      serverId: "srv_homelab",
      hostLabel: "homelab-box",
      target: { serverId: "srv_homelab", muxCapable: true, muxProviders: new Set(["mux-pi"]), boundAgents: boundChats([]) },
    };

    const cases: Array<{ name: string; item: ReturnType<typeof flatItem>; status: TestRemoteMachineStatus; expected: string }> = [
      {
        name: "ready, provider not registered",
        item: rexItem("/repo", "mux-codex"),
        status: readyTarget,
        expected: "Paseo host homelab-box does not register mux-codex yet. Update paseo-mux on homelab to attach a chat here.",
      },
      {
        name: "ready, no working folder",
        item: rexItem(null),
        status: readyTarget,
        expected: "Can't attach a chat on Paseo host homelab-box because this pane has no working folder path.",
      },
      {
        name: "loading",
        item: rexItem(),
        status: { kind: "loading", serverId: "srv_homelab", hostLabel: "homelab-box" },
        expected: "Checking Paseo host homelab-box…",
      },
      {
        name: "offline",
        item: rexItem(),
        status: { kind: "offline", serverId: "srv_homelab", hostLabel: "homelab-box", connectionStatus: "error" },
        expected: "Paseo host homelab-box is offline (unreachable). Bring it online in Paseo to open or attach chats here.",
      },
      {
        name: "missing-plugin",
        item: rexItem(),
        status: { kind: "missing-plugin", serverId: "srv_homelab", hostLabel: "homelab-box" },
        expected: "Paseo host homelab-box is online, but paseo-mux is not installed there yet. Run this on homelab to open or attach chats here.",
      },
      {
        name: "no-backend",
        item: rexItem(),
        status: { kind: "no-backend", serverId: "srv_homelab", hostLabel: "homelab-box", reason: null },
        expected: "paseo-mux on Paseo host homelab-box has no terminal backend available. Make tmux, herdr-core or Rex (Experimental) reachable there to open or attach chats here.",
      },
      {
        name: "ambiguous",
        item: rexItem(),
        status: { kind: "ambiguous" },
        expected: "Multiple Paseo hosts match homelab. Map homelab to one host or give it a unique name in Paseo.",
      },
      {
        name: "query-error",
        item: rexItem(),
        status: { kind: "query-error", serverId: "srv_homelab", hostLabel: "homelab-box", error: "daemon timeout" },
        expected: "Couldn't load chats from Paseo host homelab-box (daemon timeout).",
      },
      {
        name: "unmatched",
        item: rexItem(),
        status: { kind: "unmatched" },
        expected: "No online Paseo host matched homelab. Map it to a connected host, or install Paseo and paseo-mux on homelab.",
      },
    ];

    for (const c of cases) {
      resetHooks();
      const hosts = makeRemoteHosts(new Map([["homelab", c.status]]));
      const tree = await renderPaneSheet({ item: c.item, remoteHosts: hosts, navigation: nav, compact: true });
      const card = collectElements(tree, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")[0];
      expect(card, c.name).toBeDefined();
      const cardText = textContent(card);
      expect(cardText, c.name).toContain(c.expected);
      expect(cardText, c.name).not.toContain("open its terminal");
      expect(collectElements(tree, (el) => el.type === Button && el.props?.label === "Open in terminal"), c.name).toEqual([]);
    }

    // Legacy client (no remoteHosts): concise setup hint without terminal promise.
    resetHooks();
    const legacyTree = await renderPaneSheet({ item: rexItem(), navigation: nav, compact: true });
    const legacyCard = collectElements(legacyTree, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")[0];
    expect(textContent(legacyCard)).toContain("needs homelab's own Paseo daemon");
    expect(textContent(legacyCard)).not.toContain("open its terminal");
  });

  it("supports cross-host Rex remote panes (ready, offline, and legacy omitted remoteHosts), and keeps local panes banner-free", async () => {
    const readyHosts = makeRemoteHosts(
      new Map([
        [
          "homelab",
          {
            kind: "ready",
            serverId: "srv_homelab",
            hostLabel: "homelab",
            target: {
              serverId: "srv_homelab",
              muxCapable: true,
              muxProviders: new Set(["mux-pi"]),
              boundAgents: boundChats([["hc:t3", "remote-agent-1"], ["rex:block:b-1", "rex-remote-1"]]),
            },
          },
        ],
      ]),
    );

    const rexBoundItem = flatItem(
      piAgent("rex:homelab/block:b-1", {
        backend: "rex",
        attach: null,
        attachCommand: "",
      }),
    );
    const rexBoundTree = await renderPaneSheet({ item: rexBoundItem, remoteHosts: readyHosts, navigation: nav, compact: true });
    expect(collectElements(rexBoundTree, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")).toEqual([]);
    expect(collectElements(rexBoundTree, (el) => el.type === Button).map((b) => [b.props?.label, b.props?.kind])).toEqual([
      ["Open chat", "primary"],
      ["Close pane", "outline"],
    ]);

    resetHooks();
    const rexUnboundItem = flatItem(
      piAgent("rex:homelab/block:b-2", {
        backend: "rex",
        attach: null,
        attachCommand: "",
      }),
    );
    const rexUnboundTree = await renderPaneSheet({ item: rexUnboundItem, remoteHosts: readyHosts, navigation: nav, compact: true });
    expect(collectElements(rexUnboundTree, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")).toEqual([]);
    expect(collectElements(rexUnboundTree, (el) => el.type === Button).map((b) => [b.props?.label, b.props?.kind])).toEqual([
      ["Attach a chat", "primary"],
      ["Close pane", "outline"],
    ]);

    // Offline remote Rex host shows the offline hint without the install command.
    resetHooks();
    const offlineHosts = makeRemoteHosts(
      new Map([["homelab", { kind: "offline", serverId: "srv_homelab", hostLabel: "homelab", connectionStatus: "offline" }]]),
    );
    const rexOfflineTree = await renderPaneSheet({ item: rexUnboundItem, remoteHosts: offlineHosts, navigation: nav, compact: true });
    const rexOfflineCard = collectElements(rexOfflineTree, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")[0];
    expect(rexOfflineCard).toBeDefined();
    expect(textContent(rexOfflineCard)).toContain("Paseo host homelab is offline");
    expect(textContent(rexOfflineCard)).not.toContain(PASEO_MUX_INSTALL_COMMAND);

    // Omitted remoteHosts (legacy client) preserves default setup card for both Rex and herdr-core.
    resetHooks();
    const rexWithoutHostsTree = await renderPaneSheet({ item: rexBoundItem, navigation: nav, compact: true });
    const rexLegacyCard = collectElements(rexWithoutHostsTree, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")[0];
    expect(textContent(rexLegacyCard)).toContain("needs homelab's own Paseo daemon");
    expect(textContent(rexLegacyCard)).toContain(PASEO_MUX_INSTALL_COMMAND);

    resetHooks();
    const hcWithoutHostsTree = await renderPaneSheet({
      item: flatItem(piAgent("hc:homelab/t3", { attach: { command: "hc", args: ["attach", "homelab/t3"] }, attachCommand: "" })),
      navigation: nav,
      compact: true,
    });
    const legacyCard = collectElements(hcWithoutHostsTree, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")[0];
    expect(textContent(legacyCard)).toContain("needs homelab's own Paseo daemon");
    expect(textContent(legacyCard)).toContain(PASEO_MUX_INSTALL_COMMAND);

    // Local pane on desktop omits Open chat / Open in terminal (inline on row) and keeps Restart + Close pane.
    resetHooks();
    const localDesktopTree = await renderPaneSheet({
      item: flatItem(piAgent("hc:t1", { attach: { command: "hc", args: ["attach", "t1"] }, attachCommand: "" })),
      remoteHosts: readyHosts,
      navigation: nav,
      compact: false,
    });
    expect(collectElements(localDesktopTree, (el) => el.type === Banner)).toEqual([]);
    expect(collectElements(localDesktopTree, (el) => el.type === Button).map((b) => b.props?.label)).toEqual([
      "Restart agent",
      "Close pane",
    ]);

    // Local pane on compact mobile keeps Attach a chat & Open in terminal.
    resetHooks();
    const localCompactTree = await renderPaneSheet({
      item: flatItem(piAgent("hc:t1", { attach: { command: "hc", args: ["attach", "t1"] }, attachCommand: "" })),
      remoteHosts: readyHosts,
      navigation: nav,
      compact: true,
    });
    expect(collectElements(localCompactTree, (el) => el.type === Button).map((b) => b.props?.label)).toEqual([
      "Attach a chat",
      "Open in terminal",
      "Restart agent",
      "Close pane",
    ]);
  });
});

describe("PaneSheet close pane confirmation, archive toggle, and mutation guards", () => {
  it("shows Close pane for local panes, opens confirmation on click, hides toggle when unlinked, and passes archiveChat: false", async () => {
    const item = flatItem(piAgent("hc:pane-10", { paneId: "hc:p-10", title: "Dev shell", paseoAgentId: null, duplicateChatIds: [] }));
    const initialTree = await renderPaneSheet({ item });

    const closeTrigger = collectElements(initialTree, (el) => el.type === Button && el.props?.label === "Close pane")[0];
    expect(closeTrigger?.props).toMatchObject({ kind: "outline", disabled: false });

    // First click only reveals the confirmation (never closes immediately).
    (closeTrigger!.props!.onPress as () => void)();
    expect(mockCloseMutation.mutate).not.toHaveBeenCalled();
    expect(mockCloseRpc).not.toHaveBeenCalled();

    const confirmTree = await renderPaneSheet({ item });
    const card = confirmCards(confirmTree, "Close Dev shell?")[0];
    expect(card).toBeDefined();
    expect(textContent(card)).toContain("Pi will quit. The tab closes too if this is its last pane.");
    // No linked chats -> no archive checkbox.
    expect(collectElements(card, (el) => el.type === "Pressable" && el.props?.accessibilityRole === "checkbox")).toEqual([]);

    const buttons = collectElements(card, (el) => el.type === Button);
    const confirmBtn = buttons.find((b) => b.props?.label === "Close pane");
    const cancelBtn = buttons.find((b) => b.props?.label === "Cancel");
    expect(confirmBtn?.props).toMatchObject({ kind: "destructive", disabled: false });
    expect(cancelBtn?.props).toMatchObject({ kind: "outline", disabled: false });

    // Confirm invokes closePane.mutate(false), and mutationFn calls mux.pane.close with archiveChat: false.
    waitOutTapGuard();
    (confirmBtn!.props!.onPress as () => void)();
    expect(mockCloseMutation.mutate).toHaveBeenCalledOnce();
    expect(mockCloseMutation.mutate).toHaveBeenCalledWith(false);

    const closeOptions = capturedMutations.find(
      (opts) => Array.isArray(opts.mutationKey) && opts.mutationKey[0] === "mux" && opts.mutationKey[1] === "close",
    );
    expect(closeOptions?.mutationKey).toEqual(["mux", "close", "hc:pane-10"]);
    await (closeOptions!.mutationFn as (shouldArchive: boolean) => Promise<unknown>)(false);
    expect(mockCloseRpc).toHaveBeenCalledWith({ terminalId: "hc:pane-10", paneId: "hc:p-10", archiveChat: false });

    // Cancel closes the confirmation banner without mutating.
    mockCloseMutation.mutate.mockClear();
    (cancelBtn!.props!.onPress as () => void)();
    const afterCancelTree = await renderPaneSheet({ item });
    expect(confirmCards(afterCancelTree, "Close Dev shell?")).toEqual([]);
    expect(collectElements(afterCancelTree, (el) => el.type === Button && el.props?.label === "Close pane")).toHaveLength(1);
    expect(mockCloseMutation.mutate).not.toHaveBeenCalled();
  });

  it("defaults archive toggle ON for linked chats inside PaneSheet close confirmation, supports toggling off, and Cancel dismisses confirmation", async () => {
    const linkedItem = flatItem(
      piAgent("hc:pane-11", { paneId: "hc:p-11", title: "API worker", paseoAgentId: "chat-1", duplicateChatIds: ["chat-old"] }),
    );
    const onClose = vi.fn();
    const initialTree = await renderPaneSheet({ item: linkedItem, onClose });
    const closeTrigger = collectElements(initialTree, (el) => el.type === Button && el.props?.label === "Close pane")[0]!;
    (closeTrigger.props!.onPress as () => void)();
    const confirmTree = await renderPaneSheet({ item: linkedItem, onClose });

    const card = confirmCards(confirmTree, "Close API worker?")[0]!;
    expect(card).toBeDefined();

    const checkbox = collectElements(card, (el) => el.type === "Pressable" && el.props?.accessibilityRole === "checkbox")[0];
    expect(checkbox).toBeDefined();
    expect(checkbox!.props?.accessibilityState).toEqual({ checked: true, disabled: false });
    expect(checkbox!.props?.["aria-checked"]).toBe(true);
    expect(checkbox!.props?.accessibilityLabel).toBe("Also archive linked Paseo chats");
    // Checked box draws Lucide Check icon instead of raw Unicode "✓".
    const checkedIcons = collectElements(checkbox, (el) => el.type === "Icon");
    expect(checkedIcons).toHaveLength(1);
    expect(checkedIcons[0]!.props).toMatchObject({ name: "Check", size: 12 });
    expect(textContent(checkbox)).not.toContain("✓");

    // Default ON -> confirm passes archiveChat: true.
    const confirmOn = collectElements(card, (el) => el.type === Button && el.props?.label === "Close pane")[0]!;
    waitOutTapGuard();
    (confirmOn.props!.onPress as () => void)();
    expect(mockCloseMutation.mutate).toHaveBeenCalledWith(true);

    // Toggle OFF -> confirm passes archiveChat: false.
    mockCloseMutation.mutate.mockClear();
    (checkbox!.props!.onPress as () => void)();
    const toggledTree = await renderPaneSheet({ item: linkedItem, onClose });
    const toggledCard = confirmCards(toggledTree, "Close API worker?")[0]!;
    const toggledCheckbox = collectElements(toggledCard, (el) => el.type === "Pressable" && el.props?.accessibilityRole === "checkbox")[0]!;
    expect(toggledCheckbox.props?.accessibilityState).toEqual({ checked: false, disabled: false });
    expect(toggledCheckbox.props?.["aria-checked"]).toBe(false);
    expect(collectElements(toggledCheckbox, (el) => el.type === "Icon")).toEqual([]);

    const confirmOff = collectElements(toggledCard, (el) => el.type === Button && el.props?.label === "Close pane")[0]!;
    (confirmOff.props!.onPress as () => void)();
    expect(mockCloseMutation.mutate).toHaveBeenCalledWith(false);

    // Cancel collapses the inline confirmation without mutating.
    mockCloseMutation.mutate.mockClear();
    const cancelBtn = collectElements(toggledCard, (el) => el.type === Button && el.props?.label === "Cancel")[0]!;
    (cancelBtn.props!.onPress as () => void)();
    const afterCancelTree = await renderPaneSheet({ item: linkedItem, onClose });
    expect(confirmCards(afterCancelTree, "Close API worker?")).toEqual([]);
    expect(mockCloseMutation.mutate).not.toHaveBeenCalled();

    const closeOptions = capturedMutations.find(
      (opts) => Array.isArray(opts.mutationKey) && opts.mutationKey[1] === "close",
    )!;
    await (closeOptions.mutationFn as (shouldArchive: boolean) => Promise<unknown>)(true);
    expect(mockCloseRpc).toHaveBeenCalledWith({ terminalId: "hc:pane-11", paneId: "hc:p-11", archiveChat: true });
  });

  it("shows archive toggle in PaneSheet close confirmation for duplicateChatIds-only panes with singular label when only 1 linked chat exists", async () => {
    const dupOnly = flatItem(piAgent("hc:pane-12", { paneId: "hc:p-12", paseoAgentId: null, duplicateChatIds: ["dup-1"] }));
    const initialTree = await renderPaneSheet({ item: dupOnly });
    const closeTrigger = collectElements(initialTree, (el) => el.type === Button && el.props?.label === "Close pane")[0]!;
    (closeTrigger.props!.onPress as () => void)();
    const confirmTree = await renderPaneSheet({ item: dupOnly });
    const checkbox = collectElements(confirmTree, (el) => el.type === "Pressable" && el.props?.accessibilityRole === "checkbox")[0];
    expect(checkbox).toBeDefined();
    expect(checkbox!.props?.accessibilityState).toEqual({ checked: true, disabled: false });
    expect(checkbox!.props?.["aria-checked"]).toBe(true);
    expect(checkbox!.props?.accessibilityLabel).toBe("Also archive linked Paseo chat");
  });

  it("guards against duplicate concurrent closes via useIsMutating and reports success, partial archive failure, and error toasts", async () => {
    const item = flatItem(piAgent("hc:pane-99", { paneId: "hc:p-99" }));
    const onChanged = vi.fn();
    const onClose = vi.fn();

    mockIsMutatingImpl = (filters) => {
      const key = filters?.mutationKey;
      return Array.isArray(key) && key[0] === "mux" && key[1] === "close" && key[2] === "hc:pane-99" ? 1 : 0;
    };

    const reopenedTree = await renderPaneSheet({ item, onChanged, onClose });
    expect(mockIsMutatingSpy).toHaveBeenCalledWith({ mutationKey: ["mux", "close", "hc:pane-99"] });
    const closingTrigger = collectElements(reopenedTree, (el) => el.type === Button && el.props?.label === "Closing…")[0];
    expect(closingTrigger?.props?.disabled).toBe(true);
    (closingTrigger!.props!.onPress as () => void)();
    expect(mockCloseMutation.mutate).not.toHaveBeenCalled();

    // Success without failures -> onChanged, onClose, success toast.
    const closeOptions = capturedMutations.find(
      (opts) => Array.isArray(opts.mutationKey) && opts.mutationKey[1] === "close",
    )!;
    (closeOptions.onSuccess as (res: unknown) => void)({ closed: true, archived: ["c1"], archiveFailures: [] });
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mockToast.show).toHaveBeenCalledWith("Pane closed", { variant: "success" });

    // Partial archive failure -> warning toast naming the first failure.
    mockToast.show.mockClear();
    (closeOptions.onSuccess as (res: unknown) => void)({
      closed: true,
      archived: ["c1"],
      archiveFailures: [{ id: "c2", error: "chat locked" }],
    });
    expect(onChanged).toHaveBeenCalledTimes(2);
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(mockToast.show).toHaveBeenCalledWith("Pane closed, but couldn't archive 1 of 2 linked chats: chat locked", { variant: "warning" });

    // Error -> toast.error with errorMessage.
    (closeOptions.onError as (err: unknown) => void)(new Error("backend refused kill"));
    expect(mockToast.error).toHaveBeenCalledWith("backend refused kill");
  });
});

describe("PaneSheet close / restart actions and compact touch targets (Issue #214)", () => {
  const nav = { openAgent: vi.fn(), openWorkspace: vi.fn() };

  it("keeps the resting sheet to one calm actions row, and a confirmation takes that row's place", async () => {
    const stylesPath = "../client/ui/styles.js";
    const { paletteFor, useStyles: makeStyles } = (await import(stylesPath)) as {
      paletteFor: (t: typeof theme) => { statusDanger: string };
      useStyles: (t: typeof theme, compact: boolean) => Record<string, Record<string, unknown>>;
    };
    const wideStyles = makeStyles(theme, false);
    const item = flatItem(piAgent("hc:t1", { paseoAgentId: "chat-1", duplicateChatIds: ["chat-old"] }));
    const render = () => renderPaneSheet({ item, navigation: nav, styles: wideStyles });
    const rows = (tree: unknown) =>
      collectElements(tree, (el) => el.type === "View" && el.props?.style === wideStyles.actions).map(buttonLabels);

    const tree = await render();
    expect(textContent(tree)).not.toContain("DANGER ZONE");
    expect(collectElements(tree, (el) => el.type === "View" && Boolean((el.props?.style as { borderTopWidth?: number } | undefined)?.borderTopWidth))).toEqual([]);
    // Primary actions and the destructive ones stay in separate rows.
    expect(rows(tree)).toEqual([["Archive 1 duplicate chat"], ["Restart agent", "Close pane"]]);

    const [restart, close] = ["Restart agent", "Close pane"].map(
      (label) => collectElements(tree, (el) => el.type === Button && el.props?.label === label)[0]!,
    );
    expect(restart!.props).not.toHaveProperty("kind");
    expect(restart!.props?.styles).toBe(wideStyles);
    // Neutral outline border, danger-coloured text.
    const closeStyles = close!.props?.styles as Record<string, Record<string, unknown>>;
    expect(close!.props?.kind).toBe("outline");
    expect(closeStyles.outline).toBe(wideStyles.outline);
    expect(closeStyles.secondaryText).toMatchObject({ color: paletteFor(theme).statusDanger });

    (close!.props!.onPress as () => void)();
    const closeTree = await render();
    expect(rows(closeTree)).toEqual([["Archive 1 duplicate chat"]]);
    expect(buttonLabels(closeTree)).not.toContain("Restart agent");
    // Wide screens: Cancel, then the confirming button.
    const closeCard = confirmCards(closeTree, "Close Pi session?")[0];
    expect(buttonLabels(closeCard)).toEqual(["Cancel", "Close pane"]);
    (collectElements(closeCard, (el) => el.type === Button && el.props?.label === "Cancel")[0]!.props!.onPress as () => void)();

    const restartTrigger = collectElements(await render(), (el) => el.type === Button && el.props?.label === "Restart agent")[0]!;
    (restartTrigger.props!.onPress as () => void)();
    const restartTree = await render();
    expect(buttonLabels(restartTree)).not.toContain("Close pane");
    expect(buttonLabels(confirmCards(restartTree, "Restart Pi session?")[0])).toEqual(["Cancel", "Restart"]);
    expect(mockCloseMutation.mutate).not.toHaveBeenCalled();
    expect(mockRestartMutation.mutate).not.toHaveBeenCalled();
  });

  it("names a working remote agent, its host and the chat left there, without PID or backend", async () => {
    const item = flatItem(piAgent("hc:homelab/t3", { status: "working", pid: 982 }));
    const remoteHosts = makeRemoteHosts(
      new Map([
        [
          "homelab",
          {
            kind: "ready",
            serverId: "srv_homelab",
            hostLabel: "homelab",
            target: {
              serverId: "srv_homelab",
              muxCapable: true,
              muxProviders: new Set(["mux-pi"]),
              boundAgents: boundChats([["hc:t3", "remote-agent-1"]]),
            },
          },
        ],
      ]),
    );
    const tree = await renderPaneSheet({ item, remoteHosts, navigation: nav });
    expect(buttonLabels(tree)).not.toContain("Restart agent");
    (collectElements(tree, (el) => el.type === Button && el.props?.label === "Close pane")[0]!.props!.onPress as () => void)();
    const card = confirmCards(await renderPaneSheet({ item, remoteHosts, navigation: nav }), "Close Pi session on homelab?")[0]!;
    const text = textContent(card);
    expect(text).toContain("Pi is still working and will be cut off.");
    expect(text).toContain("The linked chat on homelab is not archived.");
    expect(text).not.toMatch(/PID|982|herdr-core|verified/);
  });

  it("preserves full-width mobile button geometry (no horizontal danger-zone inset) and >= 44pt touch targets in compact mode", async () => {
    const stylesPath = "../client/ui/styles.js";
    const { HIT, useStyles: makeStyles } = (await import(stylesPath)) as {
      HIT: number;
      useStyles: (t: typeof theme, compact: boolean) => Record<string, Record<string, unknown>>;
    };
    const compactStyles = makeStyles(theme, true);

    const item = flatItem(
      piAgent("hc:t-mobile", {
        attach: { command: "hc", args: ["attach", "t-mobile"] },
        attachCommand: "",
        paseoAgentId: "chat-mobile",
      }),
    );
    const tree = await renderPaneSheet({ item, navigation: nav, styles: compactStyles, compact: true });

    // Both primary and destructive action groups use compact full-width stacked `styles.actions`.
    const actionContainers = collectElements(tree, (el) => el.type === "View" && el.props?.style === compactStyles.actions);
    expect(actionContainers).toHaveLength(2);
    expect(compactStyles.actions).toMatchObject({ flexDirection: "column", flexWrap: "nowrap", alignItems: "stretch" });

    // Every button's box style (including the danger-text override) keeps minHeight >= HIT (44pt) in compact mode.
    const buttons = collectElements(tree, (el) => el.type === Button);
    expect(buttons.length).toBeGreaterThanOrEqual(4);
    for (const btn of buttons) {
      const btnStyles = btn.props?.styles as Record<string, Record<string, unknown>>;
      const kind = (btn.props?.kind as string | undefined) ?? "secondary";
      expect(Number(btnStyles[kind]?.minHeight)).toBeGreaterThanOrEqual(HIT);
    }

    // PaneSheet inline close confirmation archive checkbox keeps >= HIT (44pt) touch targets in compact mode.
    const closeTrigger = collectElements(tree, (el) => el.type === Button && el.props?.label === "Close pane")[0]!;
    (closeTrigger.props!.onPress as () => void)();
    const confirmTree = await renderPaneSheet({ item, navigation: nav, styles: compactStyles, compact: true });
    // Stacked full width: the confirming button on top, Cancel at the bottom.
    const card = confirmCards(confirmTree, "Close Pi session?")[0];
    expect(buttonLabels(card)).toEqual(["Close pane", "Cancel"]);
    for (const btn of collectElements(card, (el) => el.type === Button)) {
      const btnStyles = btn.props?.styles as Record<string, Record<string, unknown>>;
      expect(Number(btnStyles[btn.props?.kind as string]?.minHeight)).toBeGreaterThanOrEqual(HIT);
    }
    const closeCheckbox = collectElements(confirmTree, (el) => el.type === "Pressable" && el.props?.accessibilityRole === "checkbox")[0]!;
    const checkboxStyleFn = closeCheckbox.props!.style as (s: { pressed: boolean }) => Array<Record<string, unknown> | false>;
    const checkboxResolved = Object.assign({}, ...checkboxStyleFn({ pressed: false }).filter(Boolean));
    expect(Number(checkboxResolved.minHeight)).toBeGreaterThanOrEqual(HIT);
  });

  it("lets the user pick a non-current Paseo host and confirm saving or removing an alias from PaneSheet (#248)", async () => {
    const nav = { openAgent: vi.fn(), openWorkspace: vi.fn() };
    const remoteItem = flatItem(
      piAgent("hc:homelab/t3", {
        attach: { command: "herdr-core", args: ["attach", "homelab/t3"] },
        attachCommand: "herdr-core attach homelab/t3",
        canRestart: false,
      }),
    );
    const setAlias = vi.fn(async (_machine: string, _serverId: string) => true);
    const removeAlias = vi.fn(async (_machine: string) => true);
    const baseHosts: TestRemoteHostsState = {
      supported: true,
      currentServerId: "srv_local",
      byMachine: new Map([["homelab", { kind: "unmatched" }]]),
      refreshRemote: vi.fn(),
      markMissingPlugin: vi.fn(),
      recordOptimisticBind: vi.fn(),
      availableHosts: [
        { serverId: "srv_box", label: "My Home Server", status: "online" },
        { serverId: "srv_off", label: "Sleeping Lab", status: "offline" },
      ],
      aliases: {},
      canEditAliases: true,
      savingAliases: false,
      aliasSaveError: null,
      setAlias,
      removeAlias,
    };

    // 1. Unmatched remote card offers "Map to Paseo host" + collapsible "Show install command"; nothing is auto-saved.
    const tree1 = await renderPaneSheet({ item: remoteItem, remoteHosts: baseHosts, navigation: nav });
    const card1 = collectElements(tree1, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")[0]!;
    const mapBtn = collectElements(card1, (el) => el.type === Button && el.props?.label === "Map to Paseo host")[0];
    expect(mapBtn).toBeDefined();
    expect(setAlias).not.toHaveBeenCalled();
    // Install command starts collapsed beside "Map to Paseo host" and expands on demand.
    expect(textContent(card1)).not.toContain(PASEO_MUX_INSTALL_COMMAND);
    const toggleInstallBtn = collectElements(card1, (el) => el.type === Button && el.props?.label === "Show install command")[0]!;
    expect(toggleInstallBtn).toBeDefined();
    (toggleInstallBtn.props!.onPress as () => void)();
    const expandedTree = await renderPaneSheet({ item: remoteItem, remoteHosts: baseHosts, navigation: nav });
    const expandedCard = collectElements(expandedTree, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")[0]!;
    expect(textContent(expandedCard)).toContain(PASEO_MUX_INSTALL_COMMAND);

    // 2. Clicking "Map to Paseo host" opens inline radio picker with Save alias disabled until a host is chosen.
    (mapBtn!.props!.onPress as () => void)();
    const tree2 = await renderPaneSheet({ item: remoteItem, remoteHosts: baseHosts, navigation: nav });
    const card2 = collectElements(tree2, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")[0]!;
    const radios = collectElements(card2, (el) => el.type === "Pressable" && el.props?.accessibilityRole === "radio");
    expect(radios).toHaveLength(2);
    expect(radios.map((r) => r.props?.accessibilityLabel)).toEqual([
      "My Home Server (srv_box)",
      "Sleeping Lab (srv_off) · offline",
    ]);
    const disabledSave = collectElements(card2, (el) => el.type === Button && el.props?.label === "Save alias")[0]!;
    expect(disabledSave.props?.disabled).toBe(true);

    // 3. Selecting a host highlights it WITHOUT auto-saving.
    (radios[0]!.props!.onPress as () => void)();
    expect(setAlias).not.toHaveBeenCalled();
    const tree3 = await renderPaneSheet({ item: remoteItem, remoteHosts: baseHosts, navigation: nav });
    const card3 = collectElements(tree3, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")[0]!;
    const saveBtn = collectElements(card3, (el) => el.type === Button && el.props?.label === "Save alias")[0]!;
    expect(saveBtn.props?.disabled).toBe(false);

    // 4. Confirming "Save alias" saves `machine -> serverId` and shows success toast.
    await (saveBtn.props!.onPress as () => Promise<void>)();
    expect(setAlias).toHaveBeenCalledExactlyOnceWith("homelab", "srv_box");
    expect(mockToast.show).toHaveBeenCalledWith("Mapped homelab to My Home Server", { variant: "success" });

    // 5. Stale alias pointing to a missing host shows warning card + "Change Paseo host" & "Remove alias".
    resetHooks();
    const staleTree = await renderPaneSheet({
      item: remoteItem,
      remoteHosts: { ...baseHosts, aliases: { homelab: "srv_deleted" } },
      navigation: nav,
    });
    const staleCard = collectElements(staleTree, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")[0]!;
    expect(textContent(staleCard)).toContain("homelab is aliased to Paseo host srv_deleted, which is not configured here");
    expect(collectElements(staleCard, (el) => el.type === Button && el.props?.label === "Change Paseo host")).toHaveLength(1);
    const removeBtn = collectElements(staleCard, (el) => el.type === Button && el.props?.label === "Remove alias")[0]!;
    await (removeBtn.props!.onPress as () => Promise<void>)();
    expect(removeAlias).toHaveBeenCalledExactlyOnceWith("homelab");

    // 6. Stale alias pointing to the current host warns that self-mapping isn't allowed.
    resetHooks();
    const selfAliasTree = await renderPaneSheet({
      item: remoteItem,
      remoteHosts: { ...baseHosts, aliases: { homelab: "srv_local" } },
      navigation: nav,
    });
    const selfCard = collectElements(selfAliasTree, (el) => el.type === "View" && el.props?.accessibilityRole === "alert")[0]!;
    expect(textContent(selfCard)).toContain("Saved alias for homelab points to this host (srv_local)");
  });
});

describe("PaneSheet confirm buttons ignore the tail of a double tap", () => {
  const press = (tree: unknown, label: string) =>
    (collectElements(tree, (el) => el.type === Button && el.props?.label === label)[0]!.props!.onPress as () => void)();

  it("refuses Close pane and Restart right after their card opened, while Cancel always works", async () => {
    const item = flatItem(piAgent("tmux:%20", { paneId: "tmux:%20" }));
    for (const [trigger, confirm, mutate] of [
      ["Close pane", "Close pane", mockCloseMutation.mutate],
      ["Restart agent", "Restart", mockRestartMutation.mutate],
    ] as const) {
      press(await renderPaneSheet({ item }), trigger);
      const tree = await renderPaneSheet({ item });
      press(tree, confirm);
      clock += 499;
      press(tree, confirm);
      expect(mutate).not.toHaveBeenCalled();
      clock += 1;
      press(tree, confirm);
      expect(mutate).toHaveBeenCalledOnce();

      // Cancel needs no wait, and a card opened again starts its own time.
      press(tree, "Cancel");
      press(await renderPaneSheet({ item }), trigger);
      press(await renderPaneSheet({ item }), "Cancel");
      const restingTree = await renderPaneSheet({ item });
      expect(buttonLabels(restingTree)).toContain(trigger);
      press(restingTree, trigger);
      press(await renderPaneSheet({ item }), confirm);
      expect(mutate).toHaveBeenCalledOnce();
      press(await renderPaneSheet({ item }), "Cancel");
    }
  });

  it("starts over when Close anyway takes the place of Close pane", async () => {
    const item = flatItem(piAgent("tmux:%21", { paneId: "tmux:%21" }));
    press(await renderPaneSheet({ item }), "Close pane");
    await renderPaneSheet({ item });
    waitOutTapGuard();
    const options = capturedMutations.find((opts) => Array.isArray(opts.mutationKey) && opts.mutationKey[1] === "close")!;
    (options.onSuccess as (res: unknown) => void)({ closed: false, status: "unverified", reason: "Unreadable.", archived: [], archiveFailures: [] });

    const tree = await renderPaneSheet({ item });
    press(tree, "Close anyway");
    expect(mockCloseMutation.mutate).not.toHaveBeenCalled();
    waitOutTapGuard();
    press(tree, "Close anyway");
    expect(mockCloseMutation.mutate).toHaveBeenCalledWith({ archiveChat: false, confirmUnverified: true });
  });

  it("does not let a clock that is set back hold the button", async () => {
    const path = "../client/helpers-pane-actions.js";
    const { tappedTooSoon } = (await import(path)) as { tappedTooSoon(shownAt: number, now: number): boolean };
    expect([tappedTooSoon(10_000, 10_000), tappedTooSoon(10_000, 9_900), tappedTooSoon(10_000, 1_000)]).toEqual([true, true, false]);
  });
});

describe("PaneSheet close-identity verification UX", () => {
  const closeIdentity = {
    plain: false,
    agentKind: "pi",
    sessionRef: { kind: "path", value: "/tmp/pi-session.jsonl" },
    pid: 4242,
    processInstanceId: "4242@1000",
    shellPid: 1000,
    shellInstanceId: "1000@500",
  };

  it("forwards expected closeIdentity and handles status=changed by refreshing, closing, and warning", async () => {
    const item = flatItem(
      piAgent("tmux:%12", {
        paneId: "tmux:%12",
        title: "Worker Pi",
        paseoAgentId: "chat-12",
        closeIdentity,
      }),
    );
    const onChanged = vi.fn();
    const onClose = vi.fn();
    await renderPaneSheet({ item, onChanged, onClose });

    const closeOptions = capturedMutations.find(
      (opts) => Array.isArray(opts.mutationKey) && opts.mutationKey[0] === "mux" && opts.mutationKey[1] === "close",
    );
    expect(closeOptions).toBeDefined();

    await (closeOptions!.mutationFn as (input: boolean) => Promise<unknown>)(true);
    expect(mockCloseRpc).toHaveBeenCalledWith({
      terminalId: "tmux:%12",
      paneId: "tmux:%12",
      archiveChat: true,
      expected: closeIdentity,
    });

    (closeOptions!.onSuccess as (res: unknown) => void)({
      closed: false,
      status: "changed",
      reason: "The process running in this pane changed; nothing was closed.",
      archived: [],
      archiveFailures: [],
    });
    expect(onChanged).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
    expect(mockToast.show).toHaveBeenCalledWith(
      "The process running in this pane changed; nothing was closed.",
      { variant: "warning" },
    );
  });

  it("keeps the PaneSheet confirmation open on status=unverified, switches to Close anyway with confirmUnverified, and disables it while stale", async () => {
    const item = flatItem(
      piAgent("tmux:%14", {
        paneId: "tmux:%14",
        title: "Details Pi",
        paseoAgentId: null,
        closeIdentity,
      }),
    );
    const onChanged = vi.fn();
    const onClose = vi.fn();
    const initialTree = await renderPaneSheet({ item, onChanged, onClose });
    const closeTrigger = collectElements(initialTree, (el) => el.type === Button && el.props?.label === "Close pane")[0]!;
    (closeTrigger.props!.onPress as () => void)();
    await renderPaneSheet({ item, onChanged, onClose });

    const closeOptions = capturedMutations
      .filter((opts) => Array.isArray(opts.mutationKey) && opts.mutationKey[0] === "mux" && opts.mutationKey[1] === "close")
      .at(-1);
    (closeOptions!.onSuccess as (res: unknown) => void)({
      closed: false,
      status: "unverified",
      reason: "Could not inspect the live process in this pane.",
      archived: [],
      archiveFailures: [],
    });
    expect(onClose).not.toHaveBeenCalled();

    const unverifiedTree = await renderPaneSheet({ item, onChanged, onClose });
    const card = confirmCards(unverifiedTree, "Couldn't confirm what's running here")[0];
    expect(card).toBeDefined();
    expect(textContent(card)).toContain("Could not inspect the live process in this pane.");
    expect(textContent(card)).toContain("Nothing was closed. Closing now stops whatever is running there.");
    expect(textContent(card)).not.toContain("will quit");
    const buttons = collectElements(card, (el) => el.type === Button);
    const closeAnyway = buttons.find((b) => b.props?.label === "Close anyway");
    expect(closeAnyway).toBeDefined();
    waitOutTapGuard();
    (closeAnyway!.props!.onPress as () => void)();
    expect(mockCloseMutation.mutate).toHaveBeenCalledWith({ archiveChat: false, confirmUnverified: true });

    const latestOptions = capturedMutations
      .filter((opts) => Array.isArray(opts.mutationKey) && opts.mutationKey[0] === "mux" && opts.mutationKey[1] === "close")
      .at(-1);
    mockCloseRpc.mockClear();
    await (latestOptions!.mutationFn as (input: { archiveChat: boolean; confirmUnverified?: boolean }) => Promise<unknown>)({
      archiveChat: false,
      confirmUnverified: true,
    });
    expect(mockCloseRpc).toHaveBeenCalledWith({
      terminalId: "tmux:%14",
      paneId: "tmux:%14",
      archiveChat: false,
      expected: closeIdentity,
      confirmUnverified: true,
    });

    // While stale, "Close anyway" MUST also be disabled.
    const staleTree = await renderPaneSheet({ item, onChanged, onClose, stale: true });
    const staleCard = confirmCards(staleTree, "Couldn't confirm what's running here")[0];
    const disabledCloseAnyway = collectElements(staleCard, (el) => el.type === Button && el.props?.label === "Close anyway")[0];
    expect(disabledCloseAnyway?.props?.disabled).toBe(true);
  });

  it("labels the Rex meta badge as Experimental in PaneSheet while keeping adapters and stable backends unlabelled", async () => {
    const rexItem = flatItem(
      piAgent("rex:block:exp-1", {
        paneId: "rex:block:exp-1",
        backend: "rex",
        kind: "codex",
        harness: "Codex",
        provider: "mux-codex",
        attach: null,
        attachCommand: "rex focus -b exp-1",
      }),
    );
    const tree = await renderPaneSheet({ item: rexItem, compact: true });
    const badges = collectElements(tree, (el) => el.type === Badge).map((b) => b.props?.label);
    expect(badges).toContain("Codex");
    expect(badges).toContain("Rex (Experimental)");

    resetHooks();
    const stableTmux = flatItem(
      piAgent("tmux:%9", {
        paneId: "tmux:%9",
        backend: "tmux",
        kind: "claude",
        harness: "Claude Code",
        provider: "mux-claude",
      }),
    );
    const stableTree = await renderPaneSheet({ item: stableTmux, compact: true });
    const stableBadges = collectElements(stableTree, (el) => el.type === Badge).map((b) => b.props?.label);
    expect(stableBadges).toContain("Claude Code");
    expect(stableBadges).toContain("tmux");
    expect(stableBadges.some((label) => String(label).includes("Experimental"))).toBe(false);
  });
});
