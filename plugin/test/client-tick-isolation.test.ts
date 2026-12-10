import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { overviewAgentSchema, type OverviewAgent } from "../shared/rpc.js";
import type { FlatAgent, PaneSection } from "../client/view.js";

/**
 * Real render-count and tick-isolation harness for issue #72:
 * mounts real `WorkspaceSection` -> `PaneRow` -> `PaneRowContent` -> `useTick` instances with per-instance hook state
 * and `React.memo` shallow-prop bailout, proving that leaf ticks update both visible times and VoiceOver
 * `accessibilityLabel` without re-rendering unchanged sections or parent rows, and that static / filtered / empty lists
 * schedule zero timers.
 */

interface EffectSlot {
  deps: readonly unknown[] | undefined;
  effect: () => (() => void) | void;
  cleanup?: (() => void) | void;
}

interface ComponentInstance {
  type: unknown;
  props: Record<string, unknown>;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ deps: readonly unknown[]; value: unknown }>;
  effects: EffectSlot[];
  children: Map<string, ComponentInstance>;
  output: unknown;
  renderCount: number;
  unmounted: boolean;
}

let activeInstance: ComponentInstance | null = null;
let stateIdx = 0;
let refIdx = 0;
let memoIdx = 0;
let effectIdx = 0;
let pendingEffects: number[] = [];

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

function shallowEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => Object.is(a[k], b[k]));
}

interface ElementNode {
  type: unknown;
  key?: string | number | null;
  props?: Record<string, unknown>;
}

const MEMO_TYPE = Symbol.for("react.memo");
const FRAGMENT_TYPE = Symbol.for("react.fragment");

function isComponentType(type: unknown): boolean {
  if (typeof type === "function") return true;
  return Boolean(type && typeof type === "object" && (type as { $$typeof?: symbol }).$$typeof === MEMO_TYPE);
}

function renderComponentFn(type: unknown): (props: Record<string, unknown>) => unknown {
  if (typeof type === "function") return type as (props: Record<string, unknown>) => unknown;
  return (type as { type: (props: Record<string, unknown>) => unknown }).type;
}

function unmountInstance(inst: ComponentInstance): void {
  if (inst.unmounted) return;
  inst.unmounted = true;
  for (const child of inst.children.values()) unmountInstance(child);
  inst.children.clear();
  for (const slot of inst.effects) slot.cleanup?.();
  inst.effects = [];
}

function reconcileNode(node: unknown, parent: ComponentInstance, path: string, seen: Set<string>): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (let index = 0; index < node.length; index++) {
      reconcileNode(node[index], parent, `${path}[${index}]`, seen);
    }
    return;
  }
  const el = node as ElementNode;
  if (!("type" in el)) return;
  const key = el.key != null ? `${path}:${String(el.key)}` : path;
  if (isComponentType(el.type)) {
    seen.add(key);
    const props = el.props ?? {};
    const existing = parent.children.get(key);
    if (existing && existing.type === el.type) {
      const isMemo = typeof el.type === "object" && (el.type as { $$typeof?: symbol }).$$typeof === MEMO_TYPE;
      if (isMemo && shallowEqual(existing.props, props)) return;
      existing.props = props;
      renderInstance(existing);
    } else {
      if (existing) unmountInstance(existing);
      const child: ComponentInstance = {
        type: el.type,
        props,
        states: [],
        refs: [],
        memos: [],
        effects: [],
        children: new Map(),
        output: null,
        renderCount: 0,
        unmounted: false,
      };
      parent.children.set(key, child);
      renderInstance(child);
    }
    return;
  }
  if (el.type === FRAGMENT_TYPE || typeof el.type === "string") {
    if (el.props && "children" in el.props) {
      reconcileNode(el.props.children, parent, `${key}.c`, seen);
    }
  }
}

function renderInstance(inst: ComponentInstance): void {
  if (inst.unmounted) return;
  const prevActive = activeInstance;
  const prevState = stateIdx;
  const prevRef = refIdx;
  const prevMemo = memoIdx;
  const prevEffect = effectIdx;
  const prevPending = pendingEffects;

  activeInstance = inst;
  stateIdx = 0;
  refIdx = 0;
  memoIdx = 0;
  effectIdx = 0;
  pendingEffects = [];

  inst.renderCount++;
  const output = renderComponentFn(inst.type)(inst.props);
  inst.output = output;
  const toRun = pendingEffects;

  activeInstance = prevActive;
  stateIdx = prevState;
  refIdx = prevRef;
  memoIdx = prevMemo;
  effectIdx = prevEffect;
  pendingEffects = prevPending;

  const seen = new Set<string>();
  reconcileNode(output, inst, "r", seen);
  for (const [key, child] of inst.children) {
    if (!seen.has(key)) {
      unmountInstance(child);
      inst.children.delete(key);
    }
  }

  for (const idx of toRun) {
    const slot = inst.effects[idx]!;
    slot.cleanup?.();
    slot.cleanup = slot.effect();
  }
}

function findInstances(root: ComponentInstance, targetType: unknown, out: ComponentInstance[] = []): ComponentInstance[] {
  if (root.type === targetType) out.push(root);
  for (const child of root.children.values()) findInstances(child, targetType, out);
  return out;
}

function collectText(node: unknown): string[] {
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap(collectText);
  const el = node as ElementNode;
  return el.props && "children" in el.props ? collectText(el.props.children) : [];
}

function pressableA11yLabel(node: unknown): string {
  const el = node as ElementNode | null;
  return typeof el?.props?.accessibilityLabel === "string" ? el.props.accessibilityLabel : "";
}

const appStateListeners = new Set<(state: string) => void>();
const appStateMock = {
  currentState: "active",
  addEventListener: vi.fn((_event: string, listener: (state: string) => void) => {
    appStateListeners.add(listener);
    return { remove: vi.fn(() => { appStateListeners.delete(listener); }) };
  }),
};

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useState: <T,>(init: T | (() => T)) => {
      const inst = activeInstance!;
      const idx = stateIdx++;
      if (!(idx in inst.states)) {
        inst.states[idx] = typeof init === "function" ? (init as () => T)() : init;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        if (inst.unmounted) return;
        const prev = inst.states[idx] as T;
        const value = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
        if (Object.is(prev, value)) return;
        inst.states[idx] = value;
        renderInstance(inst);
      };
      return [inst.states[idx] as T, setState] as const;
    },
    useRef: <T,>(init: T) => {
      const inst = activeInstance!;
      const idx = refIdx++;
      if (!(idx in inst.refs)) inst.refs[idx] = { current: init };
      return inst.refs[idx] as { current: T };
    },
    useMemo: <T,>(factory: () => T, deps: readonly unknown[]) => {
      const inst = activeInstance!;
      const idx = memoIdx++;
      const prev = inst.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        inst.memos[idx] = { deps, value };
        return value;
      }
      return prev.value as T;
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]) => {
      const inst = activeInstance!;
      const idx = memoIdx++;
      const prev = inst.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        inst.memos[idx] = { deps, value: fn };
        return fn;
      }
      return prev.value as T;
    },
    useEffect: (effect: () => (() => void) | void, deps?: readonly unknown[]) => {
      const inst = activeInstance!;
      const idx = effectIdx++;
      const prev = inst.effects[idx];
      if (!prev) {
        inst.effects[idx] = { deps, effect };
        pendingEffects.push(idx);
      } else if (deps === undefined || depsChanged(prev.deps, deps)) {
        prev.deps = deps;
        prev.effect = effect;
        pendingEffects.push(idx);
      }
    },
  };
});

vi.mock("react-native", () => ({
  AppState: appStateMock,
  Platform: { OS: "ios", select: <T,>(spec: { ios?: T; default?: T }) => spec.ios ?? spec.default },
  Pressable: "Pressable",
  Text: "Text",
  View: "View",
}));

vi.mock("@getpaseo/plugin/client", () => ({
  usePaseo: () => ({ workspaces: { open: vi.fn() } }),
  useRpc: () => vi.fn(async () => ({})),
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  copyText: vi.fn(async () => {}),
  Icon: "Icon",
  ProviderIcon: undefined,
  useToast: () => ({ show: vi.fn(), error: vi.fn() }),
}));

vi.mock("@tanstack/react-query", () => ({
  useIsMutating: () => 0,
  useMutation: () => ({ mutate: vi.fn(), isPending: false, error: null }),
  useQuery: () => ({ data: undefined, error: null, dataUpdatedAt: 0, refetch: vi.fn() }),
  useQueryClient: () => ({ invalidateQueries: vi.fn(async () => {}) }),
}));

const NOW = Date.parse("2026-11-12T12:00:00Z");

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

function makeFlatAgent(wsId: string, wsNumber: number, extra: Partial<OverviewAgent>): FlatAgent {
  const agent = overviewAgentSchema.parse({
    terminalId: `${wsId}:t1`,
    paneId: `${wsId}:p1`,
    name: null,
    title: "Agent",
    kind: "claude",
    harness: "Claude Code",
    provider: "mux-claude",
    status: "idle",
    cwd: "/repo",
    paseoAgentId: null,
    attachCommand: "hc attach t1",
    attach: { command: "hc", args: ["attach", "t1"] },
    inputReady: true,
    canRestart: true,
    paneNumber: 1,
    ...extra,
  });
  return {
    agent,
    workspace: { id: wsId, number: wsNumber, label: `ws-${wsNumber}`, cwd: "/repo" },
    tab: { id: `${wsId}:tab1`, number: 1, label: "main" },
    tabPanes: 1,
  };
}

function HostRoot(props: Record<string, unknown>) {
  const { sections, WorkspaceSection, useStyles, noop } = props as {
    sections: PaneSection[];
    WorkspaceSection: unknown;
    useStyles: (theme: typeof THEME, compact: boolean) => Record<string, unknown>;
    noop: () => void;
  };
  const styles = useStyles(THEME, true);
  return sections.map((section) => ({
    type: WorkspaceSection,
    key: section.workspace.id,
    props: {
      section,
      skewMs: 0,
      multiHost: false,
      canEnablePiInput: false,
      compact: true,
      theme: THEME,
      styles,
      navigation: undefined,
      onChanged: noop,
      onMore: noop,
      onNew: noop,
      onShowTerminals: noop,
    },
  }));
}

let mountedRoot: ComponentInstance | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  appStateListeners.clear();
  appStateMock.currentState = "active";
  appStateMock.addEventListener.mockClear();
  mountedRoot = null;
});

afterEach(() => {
  if (mountedRoot) unmountInstance(mountedRoot);
  mountedRoot = null;
  vi.useRealTimers();
});

describe("leaf clock tick isolation and render counts (Issue #72)", () => {
  it("ticks only active PaneRowContent leaves (updating visible times and accessibilityLabel) without re-rendering WorkspaceSection, PaneRow, or static leaves", async () => {
    const wsPath = "../client/ui/workspace-section.js";
    const rowPath = "../client/ui/pane-row.js";
    const stylesPath = "../client/ui/styles.js";
    const [{ WorkspaceSection }, { PaneRow, PaneRowContent }, { useStyles }] = await Promise.all([
      import(wsPath) as Promise<{ WorkspaceSection: { $$typeof?: symbol; type: (props: Record<string, unknown>) => unknown } }>,
      import(rowPath) as Promise<{
        PaneRow: { $$typeof?: symbol; type: (props: Record<string, unknown>) => unknown };
        PaneRowContent: { $$typeof?: symbol; type: (props: Record<string, unknown>) => unknown };
      }>,
      import(stylesPath) as Promise<{ useStyles: (theme: typeof THEME, compact: boolean) => Record<string, unknown> }>,
    ]);

    const coolingItem = makeFlatAgent("hc:ws:1", 1, {
      terminalId: "hc:t-cooling",
      title: "Cooling agent",
      status: "blocked",
      cache: {
        provider: "anthropic",
        anchorAt: new Date(NOW - 255 * 1000).toISOString(), // 45s left -> 1 Hz
        ttlSec: 300,
        ttlKnown: false,
      },
    });
    const staticShell = makeFlatAgent("hc:ws:2", 2, {
      terminalId: "hc:t-shell",
      title: "zsh",
      kind: null,
      harness: null,
      provider: null,
      status: "unknown",
      plain: true,
      isShell: true,
      program: "zsh",
    });
    const slowIdle = makeFlatAgent("hc:ws:2", 2, {
      terminalId: "hc:t-idle",
      title: "Idle agent",
      status: "idle",
      lastActivityAt: new Date(NOW - 60 * 1000).toISOString(), // 1m ago -> 15s tick
    });

    const sectionCooling: PaneSection = {
      workspace: coolingItem.workspace,
      items: [coolingItem],
      hiddenTerminals: 0,
      remoteMachines: [],
      hosts: ["local"],
    };
    const sectionUnchanged: PaneSection = {
      workspace: staticShell.workspace,
      items: [staticShell, slowIdle],
      hiddenTerminals: 0,
      remoteMachines: [],
      hosts: ["local"],
    };

    const noop = () => {};
    const makeRootProps = (sections: PaneSection[]) => ({
      sections,
      WorkspaceSection,
      useStyles,
      noop,
    });

    mountedRoot = {
      type: HostRoot,
      props: makeRootProps([sectionCooling, sectionUnchanged]),
      states: [],
      refs: [],
      memos: [],
      effects: [],
      children: new Map(),
      output: null,
      renderCount: 0,
      unmounted: false,
    };
    renderInstance(mountedRoot);

    const sections = findInstances(mountedRoot, WorkspaceSection);
    const rows = findInstances(mountedRoot, PaneRow);
    const contents = findInstances(mountedRoot, PaneRowContent);
    expect(sections).toHaveLength(2);
    expect(rows).toHaveLength(3);
    expect(contents).toHaveLength(3);

    const coolingLeaf = contents.find((m) => (m.props.item as FlatAgent).agent.terminalId === "hc:t-cooling")!;
    const shellLeaf = contents.find((m) => (m.props.item as FlatAgent).agent.terminalId === "hc:t-shell")!;
    const idleLeaf = contents.find((m) => (m.props.item as FlatAgent).agent.terminalId === "hc:t-idle")!;

    expect(collectText(coolingLeaf.output).join("")).toContain("cache 45s⚠\uFE0E est.");
    expect(pressableA11yLabel(coolingLeaf.output)).toContain("cache estimated cold in less than a minute");
    expect(pressableA11yLabel(idleLeaf.output)).toContain("active 1 minute ago");
    // Only 1 shared AppState listener across all mounted leaves (static shell didn't even subscribe).
    expect(appStateMock.addEventListener).toHaveBeenCalledTimes(1);
    expect(appStateListeners.size).toBe(1);
    // 2 timers total (1 per active row, never duplicated): 1s for coolingLeaf + 15s for idleLeaf (0 for static shellLeaf).
    expect(vi.getTimerCount()).toBe(2);

    // Advance 5 seconds: 5 1 Hz ticks on coolingLeaf ONLY.
    vi.advanceTimersByTime(5_000);
    expect(sections[0]!.renderCount).toBe(1);
    expect(sections[1]!.renderCount).toBe(1);
    for (const row of rows) expect(row.renderCount).toBe(1);
    expect(shellLeaf.renderCount).toBe(1);
    expect(idleLeaf.renderCount).toBe(1);
    expect(coolingLeaf.renderCount).toBe(6);
    expect(collectText(coolingLeaf.output).join("")).toContain("cache 40s⚠\uFE0E est.");

    // Advance another 10 seconds (15s total): idleLeaf ticks once, unchanged sections & PaneRows STILL never re-render.
    vi.advanceTimersByTime(10_000);
    expect(sections[0]!.renderCount).toBe(1);
    expect(sections[1]!.renderCount).toBe(1);
    for (const row of rows) expect(row.renderCount).toBe(1);
    expect(shellLeaf.renderCount).toBe(1);
    expect(idleLeaf.renderCount).toBe(2);
    expect(coolingLeaf.renderCount).toBe(16);
    expect(collectText(coolingLeaf.output).join("")).toContain("cache 30s⚠\uFE0E est.");

    // Advance past countdown expiry (30s more -> 45s elapsed): compact cache goes cold -> `1000 -> 60000` (speech cadence), dropping the 1 Hz timer with zero leaks.
    vi.advanceTimersByTime(30_000);
    expect(collectText(coolingLeaf.output).join("")).toContain("cache cold est.");
    expect(vi.getTimerCount()).toBe(2); // 1 slow 60s timer for coolingLeaf speech + 1 15s timer for idleLeaf
    const coolingRendersAtCold = coolingLeaf.renderCount;
    vi.advanceTimersByTime(5_000);
    expect(coolingLeaf.renderCount).toBe(coolingRendersAtCold); // no leaked 1 Hz timer

    // Advance 10s more (60s total elapsed): idleLeaf updates BOTH visible time and VoiceOver accessibilityLabel ("active 1 minute ago" -> "active 2 minutes ago") without re-rendering PaneRow or WorkspaceSection.
    vi.advanceTimersByTime(10_000);
    expect(collectText(idleLeaf.output).join("")).toContain("active 2m");
    expect(pressableA11yLabel(idleLeaf.output)).toContain("active 2 minutes ago");
    expect(sections[0]!.renderCount).toBe(1);
    expect(sections[1]!.renderCount).toBe(1);
    for (const row of rows) expect(row.renderCount).toBe(1);
    expect(shellLeaf.renderCount).toBe(1);

    // Advance 45s more (105s total, 60s after cold): coolingLeaf fires its single 60s speech tick and updates accessibilityLabel to cold-ago wording.
    vi.advanceTimersByTime(45_000);
    expect(coolingLeaf.renderCount).toBe(coolingRendersAtCold + 1);
    expect(pressableA11yLabel(coolingLeaf.output)).toContain("cache estimated cold less than a minute ago");

    // Backgrounding the app pauses all remaining leaf timers; resuming catches up immediately and re-arms.
    appStateMock.currentState = "background";
    for (const listener of appStateListeners) listener("background");
    expect(vi.getTimerCount()).toBe(0);
    const idleRendersWhileBg = idleLeaf.renderCount;
    vi.advanceTimersByTime(60_000);
    expect(idleLeaf.renderCount).toBe(idleRendersWhileBg);

    appStateMock.currentState = "active";
    for (const listener of appStateListeners) listener("active");
    expect(idleLeaf.renderCount).toBeGreaterThan(idleRendersWhileBg);
    expect(vi.getTimerCount()).toBe(2);
    expect(collectText(idleLeaf.output).join("")).toContain("active 3m");
    expect(pressableA11yLabel(idleLeaf.output)).toContain("active 3 minutes ago");
    expect(pressableA11yLabel(coolingLeaf.output)).toContain("cache estimated cold 1 minute ago");

    // Filter out active rows so only a static plain shell remains -> zero timers and zero listeners.
    mountedRoot.props = makeRootProps([{ ...sectionUnchanged, items: [staticShell] }]);
    renderInstance(mountedRoot);
    expect(vi.getTimerCount()).toBe(0);
    expect(appStateListeners.size).toBe(0);

    // Empty visible list -> still zero timers and zero listeners.
    mountedRoot.props = makeRootProps([]);
    renderInstance(mountedRoot);
    expect(vi.getTimerCount()).toBe(0);
    expect(appStateListeners.size).toBe(0);
  });
});
