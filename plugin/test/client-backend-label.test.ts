import { act, createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderTree, type MountedTree } from "./support/react-test-harness.js";

let composer: { context: string; agent: { provider: string | null; metadata: Record<string, unknown>; options?: Record<string, unknown> } };

vi.mock("react-native", () => ({ View: "View", Text: "Text", StyleSheet: { create: (styles: unknown) => styles } }));
vi.mock("@getpaseo/plugin/client", () => ({ useComposer: () => composer }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: "Icon" }));

const modulePath = "../client/backend-label.js";
let tree: MountedTree | undefined;

interface Rendered {
  readonly texts: string[];
  readonly fontSizes: number[];
  readonly svg: string;
  readonly accessibilityLabel: string;
}

async function label(
  options: { context?: string; provider?: string; mux?: unknown; compact?: boolean; fontSize?: number; agentOptions?: Record<string, unknown> } = {},
): Promise<Rendered | null> {
  const mux = "mux" in options ? options.mux : { backend: "herdr-core", terminalId: "hc:t1" };
  composer = {
    context: options.context ?? "agent",
    agent: { provider: options.provider ?? "mux-claude", metadata: mux === undefined ? {} : { mux }, options: options.agentOptions },
  };
  const { MuxBackendLabel } = (await import(modulePath)) as { MuxBackendLabel: (props: Record<string, unknown>) => null };
  tree?.unmount();
  tree = renderTree(createElement(MuxBackendLabel, {
    theme: { colors: { foregroundMuted: "#999" }, ...(options.fontSize ? { fontSize: { base: options.fontSize } } : {}) },
    layout: { compact: options.compact ?? false },
  }));
  if (tree.renderer.toJSON() === null) return null;
  const texts = tree.root.findAll((node) => (node.type as unknown) === "Text");
  const icon = tree.root.find((node) => (node.type as unknown) === "Icon");
  const root = tree.root.find((node) => (node.type as unknown) === "View" && node.props.testID === "mux-backend-label");
  return {
    texts: texts.map((node) => String(node.props.children)),
    fontSizes: texts.map((node) => Object.assign({}, ...[node.props.style].flat(Infinity)).fontSize as number),
    svg: (icon.props.icon as { svg: string }).svg,
    accessibilityLabel: String(root.props.accessibilityLabel),
  };
}

describe("MuxBackendLabel", () => {
  afterEach(() => {
    tree?.unmount();
    tree = undefined;
  });

  it("names the backend next to the mode, and as a `Backend` row in the compact sheet", async () => {
    expect((await label())?.texts).toEqual(["herdr-core"]);
    expect((await label({ mux: { backend: "tmux", terminalId: "tmux:%3" } }))?.texts).toEqual(["tmux"]);
    const rex = await label({ mux: { backend: "rex", terminalId: "rex:b2" } });
    expect(rex).toMatchObject({ texts: ["Rex"], accessibilityLabel: "Backend: Rex" });
    expect((await label({ compact: true }))?.texts).toEqual(["Backend", "herdr-core"]);
  });

  it("becomes a row when a sheet stretches it, although the layout is not compact", async () => {
    expect((await label())?.texts).toEqual(["herdr-core"]);
    const layoutWidth = (width: number) => act(() => {
      const root = tree!.root.find((node) => (node.type as unknown) === "View" && node.props.testID === "mux-backend-label");
      (root.props.onLayout as (event: unknown) => void)({ nativeEvent: { layout: { width } } });
    });
    const texts = () => tree!.root.findAll((node) => (node.type as unknown) === "Text").map((node) => String(node.props.children));
    layoutWidth(96);
    expect(texts()).toEqual(["herdr-core"]);
    layoutWidth(348);
    expect(texts()).toEqual(["Backend", "herdr-core"]);
  });

  it("draws each backend's own line icon", async () => {
    const svgs: string[] = [];
    for (const backend of ["herdr-core", "rex", "tmux"]) {
      const rendered = await label({ mux: { backend, terminalId: "t1" } });
      expect(rendered?.svg).toContain('fill="none" stroke="currentColor" stroke-width="1.8"');
      svgs.push(rendered!.svg);
    }
    expect(new Set(svgs).size).toBe(3);
  });

  it("follows Paseo's text size, and still renders in an app whose theme has none", async () => {
    expect((await label({ compact: true, fontSize: 16 }))?.fontSizes).toEqual([16, 16]);
    expect((await label())?.fontSizes).toEqual([14]);
  });

  it("keeps naming the backend in the draft `/clear` leaves, from the pane that draft goes on in", async () => {
    const draft = (terminalId: string, extra: Record<string, unknown> = {}) =>
      label({ context: "draft", agentOptions: { muxOrigin: { terminalId, agentId: "a1" }, ...extra } });
    const chat = await label();
    expect(await draft("hc:t1")).toEqual(chat);
    expect((await draft("rex:block:b2"))?.texts).toEqual(["Rex"]);
    expect((await draft("tmux:%3", { muxBackend: "auto" }))?.texts).toEqual(["tmux"]);
    expect((await draft("tmux:%3", { muxBackend: "tmux" }))?.texts).toEqual(["tmux"]);
    // These open a new pane: Paseo's own select names the backend there.
    expect(await draft("tmux:%3", { muxBackend: "herdr-core" })).toBeNull();
    expect(await draft("hc:box/t1")).toBeNull();
    expect(await draft("screen:1")).toBeNull();
    expect(await label({ context: "draft", agentOptions: { muxOrigin: null } })).toBeNull();
    expect(await label({ context: "draft", provider: "claude", agentOptions: { muxOrigin: { terminalId: "hc:t1" } } })).toBeNull();
  });

  it("shows nothing in other drafts, in other providers' chats, or before the pane is known", async () => {
    // A draft copies the old chat's metadata, but may open on another backend.
    expect(await label({ context: "draft" })).toBeNull();
    expect(await label({ context: "new-workspace" })).toBeNull();
    expect(await label({ provider: "claude" })).toBeNull();
    expect(await label({ mux: undefined })).toBeNull();
    expect(await label({ mux: { backend: "screen", terminalId: "x" } })).toBeNull();
  });
});
