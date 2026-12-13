import { describe, expect, it, vi } from "vitest";
import type { PluginTheme } from "@getpaseo/plugin";

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useCallback: <T,>(fn: T) => fn,
  };
});

vi.mock("react-native", () => ({
  Pressable: "Pressable",
  Text: "Text",
  View: "View",
}));

const ModalContent = ({ children }: { children?: unknown }) => children;
const Modal = Object.assign(({ children }: { children?: unknown }) => children, { Content: ModalContent });

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
  Modal,
}));

const SheetSection = ({ label, children }: { label?: string; children?: unknown }) => ({
  type: "SheetSection",
  props: { label, children },
});
const BackendIcon = "BackendIcon";
const Button = "Button";
const Chip = "Chip";
const HostIcon = "HostIcon";

vi.mock("../client/ui/primitives.js", () => ({
  BackendIcon,
  Button,
  Chip,
  HostIcon,
  SheetSection,
}));

interface ElementNode {
  type: unknown;
  props?: Record<string, unknown>;
}

function expand(node: unknown): unknown {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(expand);
  const el = node as ElementNode;
  if (!("type" in el)) return node;
  if (typeof el.type === "function") {
    return expand((el.type as (props: Record<string, unknown>) => unknown)(el.props ?? {}));
  }
  if (el.props && "children" in el.props) {
    return { ...el, props: { ...el.props, children: expand(el.props.children) } };
  }
  return el;
}

function collectElements(
  node: unknown,
  predicate: (el: ElementNode) => boolean,
  out: ElementNode[] = [],
): ElementNode[] {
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
    surface0: "#181B1A",
    surface1: "#212524",
    surface2: "#2A2F2D",
    border: "#343A38",
    foreground: "#F3F5F4",
    foregroundMuted: "#A2ABA7",
    accent: "#3EA89F",
    accentForeground: "#FFFFFF",
    statusSuccess: "#4CC38A",
    statusWarning: "#E5A84B",
    statusDanger: "#E5534B",
  },
} as unknown as PluginTheme;

const styles = new Proxy({}, { get: () => ({}) });

async function renderFilterSheet(overrides: Record<string, unknown> = {}) {
  const modPath = "../client/ui/filter-sheet.js";
  const { FilterSheet } = (await import(modPath)) as { FilterSheet: (props: Record<string, unknown>) => unknown };
  const onChangeHost = vi.fn();
  const onChangeBackend = vi.fn();
  const onClearAll = vi.fn();
  const onClose = vi.fn();
  const tree = expand(
    FilterSheet({
      open: true,
      hostFilter: "all",
      backendFilter: "all",
      hosts: ["local", "homelab"],
      backends: ["herdr-core", "rex", "tmux"],
      hostCounts: { all: 5, local: 3, homelab: 2 },
      backendCounts: { all: 5, "herdr-core": 3, rex: 1, tmux: 1 },
      unmatchedHosts: new Set(["homelab"]),
      onChangeHost,
      onChangeBackend,
      onClearAll,
      onClose,
      theme,
      styles,
      ...overrides,
    }),
  );
  return { tree, onChangeHost, onChangeBackend, onClearAll, onClose };
}

describe("FilterSheet", () => {
  it("renders Host radio options with unmatched annotations, Backend tabs, and hides Clear filters when none are active", async () => {
    const { tree, onChangeHost, onChangeBackend, onClose } = await renderFilterSheet();

    const radios = collectElements(tree, (el) => el.type === "Pressable" && el.props?.accessibilityRole === "radio");
    expect(radios.map((r) => [r.props?.accessibilityLabel, r.props?.ariaChecked ?? r.props?.["aria-checked"]])).toEqual([
      ["All hosts, 5", true],
      ["local, 3", false],
      ["homelab (unmatched), 2", false],
    ]);
    expect(collectElements(tree, (el) => el.type === "Icon" && el.props?.name === "Check")).toHaveLength(1);

    const tabs = collectElements(tree, (el) => el.type === Chip);
    expect(tabs.map((t) => [t.props?.label, t.props?.selected])).toEqual([
      ["All", true],
      ["herdr-core", false],
      ["Rex (Experimental)", false],
      ["tmux", false],
    ]);

    expect(collectElements(tree, (el) => el.type === Button && el.props?.label === "Clear filters")).toEqual([]);
    const doneBtn = collectElements(tree, (el) => el.type === Button && el.props?.label === "Done")[0]!;

    (radios[2]!.props!.onPress as () => void)();
    expect(onChangeHost).toHaveBeenCalledWith("homelab");
    (tabs[2]!.props!.onPress as () => void)();
    expect(onChangeBackend).toHaveBeenCalledWith("rex");
    (doneBtn.props!.onPress as () => void)();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("shows Clear filters when Host or Backend is active and hides Backend section when empty", async () => {
    const { tree, onClearAll } = await renderFilterSheet({
      hostFilter: "homelab",
      backendFilter: "all",
      backends: [],
    });

    expect(collectElements(tree, (el) => el.type === "SheetSection" && el.props?.label === "Backend")).toEqual([]);
    const clearBtn = collectElements(tree, (el) => el.type === Button && el.props?.label === "Clear filters")[0]!;
    (clearBtn.props!.onPress as () => void)();
    expect(onClearAll).toHaveBeenCalledOnce();
  });
});
