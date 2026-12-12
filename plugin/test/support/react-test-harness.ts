import { act, type ReactElement } from "react";
import TestRenderer, { type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";

const globalActFlag = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
globalActFlag.IS_REACT_ACT_ENVIRONMENT = true;

const DEPRECATION_BANNER = "react-test-renderer is deprecated.";

function createRenderer(element: ReactElement): ReactTestRenderer {
  const originalError = console.error;
  let renderer: ReactTestRenderer | undefined;
  console.error = (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].includes(DEPRECATION_BANNER)) return;
    originalError(...args);
  };
  try {
    act(() => {
      renderer = TestRenderer.create(element);
    });
  } finally {
    console.error = originalError;
  }
  if (!renderer) throw new Error("Failed to mount ReactTestRenderer");
  return renderer;
}

export interface MountedTree {
  readonly renderer: ReactTestRenderer;
  readonly root: ReactTestInstance;
  rerender(next: ReactElement): void;
  unmount(): void;
}

/**
 * Mount a real React component tree with `react-test-renderer` and `React.act`, executing real React hooks,
 * `React.memo` shallow-prop bailout, effects, and cleanup without mocking `"react"`.
 */
export function renderTree(element: ReactElement): MountedTree {
  const renderer = createRenderer(element);
  let unmounted = false;
  return {
    renderer,
    get root() {
      return renderer.root;
    },
    rerender(next: ReactElement) {
      act(() => {
        renderer.update(next);
      });
    },
    unmount() {
      if (unmounted) return;
      unmounted = true;
      act(() => {
        renderer.unmount();
      });
    },
  };
}

interface MemoComponentLike<P> {
  readonly $$typeof?: symbol;
  type: (props: P) => unknown;
}

export interface MemoRenderSpy<P> {
  readonly innerType: (props: P) => unknown;
  count(key: string): number;
  lastProps(key: string): P | undefined;
  keys(): string[];
  reset(): void;
  restore(): void;
}

/**
 * Instruments the inner render function of a `React.memo(...)` component in place so tests can assert exact
 * per-instance render counts while still letting React's own `React.memo` bailout run unmodified.
 */
export function spyMemoComponent<P>(component: unknown, keyOf: (props: P) => string): MemoRenderSpy<P> {
  const memo = component as MemoComponentLike<P>;
  const original = memo.type;
  if (typeof original !== "function") {
    throw new Error("Expected a React.memo component with a function `.type`");
  }
  const counts = new Map<string, number>();
  const propsByKey = new Map<string, P>();
  const wrapped = function MemoRenderSpyWrapper(props: P) {
    const key = keyOf(props);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    propsByKey.set(key, props);
    return original(props);
  };
  Object.defineProperty(wrapped, "name", { value: original.name || "MemoRenderSpyWrapper" });
  memo.type = wrapped;

  return {
    innerType: wrapped,
    count: (key: string) => counts.get(key) ?? 0,
    lastProps: (key: string) => propsByKey.get(key),
    keys: () => [...counts.keys()],
    reset() {
      counts.clear();
      propsByKey.clear();
    },
    restore() {
      if (memo.type === wrapped) memo.type = original;
    },
  };
}

/** Find a single mocked React Native host primitive node (e.g. `"FlatList"`, `"Pressable"`) by tag name. */
export function findHost(node: ReactTestInstance, tag: string): ReactTestInstance {
  return node.find((candidate) => (candidate.type as unknown) === tag);
}

/** Recursively collect text children from a `ReactTestInstance` subtree. */
export function collectText(node: ReactTestInstance | string | number): string[] {
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  return node.children.flatMap((child) => collectText(child));
}

export { act };
