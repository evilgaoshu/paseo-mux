import { describe, expect, it, vi } from "vitest";

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useCallback: <T,>(fn: T) => fn,
  };
});

vi.mock("react-native", () => ({
  Text: "Text",
  View: "View",
}));

const ModalContent = ({ children }: { children?: unknown }) => children;
const Modal = Object.assign(({ children }: { children?: unknown }) => children, { Content: ModalContent });

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Modal,
}));

const ErrorText = ({ error }: { error?: string | null }) => error ?? null;
const SheetSection = ({ children }: { children?: unknown }) => children;

vi.mock("../client/ui/primitives.js", () => ({
  ErrorText,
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

function textContent(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textContent).join("");
  if (node && typeof node === "object" && "props" in node) {
    return textContent((node as ElementNode).props?.children);
  }
  return "";
}

const styles = new Proxy({}, { get: () => ({}) });

describe("BackendsSheet", () => {
  it("points users to Settings → Plugins → Mux (not stale paseo-mux) and renders connection & backend health", async () => {
    // Computed specifier: tsconfig.json checks tests without JSX; Vitest resolves backends-sheet.tsx at runtime.
    const modPath = "../client/ui/backends-sheet.js";
    const { BackendsSheet } = (await import(modPath)) as {
      BackendsSheet: (props: Record<string, unknown>) => ElementNode;
    };

    const tree = expand(
      BackendsSheet({
        open: true,
        onClose: vi.fn(),
        connection: { status: "connected", version: "0.2.0" },
        backends: {
          mode: "auto",
          herdrCore: { enabled: true, available: true, version: "0.2.0", terminals: 2, error: null },
          rex: { enabled: false, available: false, version: null, sessions: 0, error: null },
          tmux: { enabled: true, available: true, version: "3.4", sessions: 1, error: null },
        },
        styles,
      }),
    );

    const text = textContent(tree);
    expect(text).toContain("Connected · 0.2.0");
    expect(text).toContain("Settings → Plugins → Mux");
    expect(text).not.toContain("Settings → Plugins → paseo-mux");
  });
});
