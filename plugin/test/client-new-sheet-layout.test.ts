import { createElement } from "react";
import type { ReactTestInstance } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BackendsHealth } from "../shared/rpc.js";
import { act, collectText, type MountedTree, renderTree } from "./support/react-test-harness.js";

vi.mock("react-native", () => ({ Platform: { OS: "web" }, Pressable: "Pressable", ScrollView: "ScrollView", Text: "Text", View: "View" }));
vi.mock("@getpaseo/plugin/client", () => ({
  usePaseo: () => ({
    workspaces: { open: vi.fn() },
    providers: { listModels: vi.fn(async () => ({ models: [] })), listModes: vi.fn(async () => ({ modes: [] })) },
  }),
  useRpc: () => vi.fn(async () => ({ sessions: [], truncated: false, unavailable: null })),
}));
vi.mock("@getpaseo/plugin/client/ui", () => {
  const Modal = Object.assign(({ children }: { children?: unknown }) => children, { Content: "ModalContent" });
  return { Icon: "Icon", Modal, ScrollView: "SheetScrollView", TextInput: "TextInput", useToast: () => ({ show: vi.fn(), error: vi.fn() }) };
});
vi.mock("@tanstack/react-query", () => ({
  useMutation: () => ({ isPending: false, error: null, mutate: vi.fn() }),
  useIsMutating: () => 0,
}));
vi.mock("../client/folder-field.js", () => ({ FolderField: "FolderField" }));
vi.mock("../client/ui/hooks.js", () => ({ useResolveHome: () => async (path: string) => path }));
vi.mock("../client/ui/primitives.js", () => ({ Button: "Button", Chip: "Chip", ErrorText: "ErrorText", SheetSection: "SheetSection" }));

const theme = {
  colors: {
    surface0: "#111111", surface1: "#1a1a1a", surface2: "#222222", border: "#333333", foreground: "#fafafa",
    foregroundMuted: "#999999", accent: "#20744a", accentForeground: "#ffffff",
    statusWarning: "#f59e0b", statusDanger: "#ef4444", statusSuccess: "#22c55e",
  },
};
const backends: BackendsHealth = {
  mode: "auto",
  herdrCore: { enabled: true, available: true, version: "0.2.0", terminals: 1, error: null },
  rex: { enabled: true, available: false, version: null, sessions: 0, error: "not running" },
  tmux: { enabled: true, available: true, version: "3.4", sessions: 1, error: null },
};
const workspace = (n: number, over: Record<string, unknown> = {}) =>
  ({ id: `hc:ws:${n}`, number: n, label: `proj-${n}`, cwd: `/repo/proj-${n}`, remoteMachines: [] as string[], ...over });
let tree: MountedTree;

/** The sheet with the real stylesheet, so colours can be asserted. */
function Styled({ sheet: NewSheet, useStyles, props }: {
  sheet: unknown;
  useStyles(theme: unknown, compact: boolean): unknown;
  props: Record<string, unknown>;
}) {
  const styles = useStyles(theme, false);
  return createElement(NewSheet as never, {
    open: true, initialWorkspaceId: "hc:ws:1", workspaces: [workspace(1)], onClose: vi.fn(), onChanged: vi.fn(), theme, styles,
    navigation: { openAgent: vi.fn(), openWorkspace: vi.fn() },
    launchAgents: [{ id: "claude", provider: "mux-claude", label: "Claude Code" }],
    backends,
    ...props,
  } as never);
}

async function mount(props: Record<string, unknown> = {}) {
  const sheet = "../client/ui/new-sheet.js";
  const styling = "../client/ui/styles.js";
  const { NewSheet } = (await import(sheet)) as { NewSheet: unknown };
  const { useStyles } = (await import(styling)) as { useStyles(theme: unknown, compact: boolean): unknown };
  const element = (next: Record<string, unknown>) => createElement(Styled, { sheet: NewSheet, useStyles, props: next });
  tree = renderTree(element(props));
  return (next: Record<string, unknown>) => tree.rerender(element({ ...props, ...next }));
}

const all = (match: (props: Record<string, unknown>, type: unknown) => boolean, from: ReactTestInstance = tree.root): ReactTestInstance[] =>
  from.findAll((node) => typeof node.type === "string" && match(node.props, node.type));
const ofType = (name: string, from?: ReactTestInstance) => all((_props, type) => type === name, from);
const press = async (node: ReactTestInstance) => { await act(async () => { node.props.onPress(); }); };
const chip = (label: string) => all((props, type) => type === "Chip" && props.label === label)[0]!;
const labelled = (label: RegExp) => all((props) => typeof props.accessibilityLabel === "string" && label.test(props.accessibilityLabel) && "onPress" in props);
const footer = () => all((props) => props["aria-live"] === "polite")[0]!;
const summary = () => collectText(footer()).join("");
const style = (node: ReactTestInstance) => Object.assign({}, ...[node.props.style].flat(3).filter(Boolean)) as Record<string, unknown>;
const summaryColor = () => style(ofType("Text", footer())[0]!).color;
const typeFolder = async (value: string) => { await act(async () => { ofType("FolderField")[0]!.props.onChangeText(value); }); };

beforeEach(() => vi.clearAllMocks());
afterEach(() => tree.unmount());

it("keeps the summary and the primary button outside the scrolling body", async () => {
  await mount();
  expect(ofType("ModalContent")[0]!.props.scrollable).toBe(false);
  const body = ofType("SheetScrollView")[0]!;
  expect(ofType("Button", body)).toEqual([]);
  expect(all((props) => props["aria-live"] === "polite", body)).toEqual([]);
  expect(ofType("Button")).toHaveLength(1);
});

it("says a tab in the picked workspace, and warns when the backend leaves it", async () => {
  await mount();
  expect(summary()).toBe("New tab in proj-1 · herdr-core");
  expect(summaryColor()).toBe(theme.colors.foregroundMuted);

  await press(labelled(/^Backend, /)[0]!);
  await press(chip("tmux"));
  // An agent gets a tab in a tmux workspace already in the folder, if there is one: only the pane is certain.
  expect(summary()).toBe("New tmux pane in /repo/proj-1");
  const warning = summaryColor();
  expect(warning).not.toBe(theme.colors.foregroundMuted);

  await press(chip("Auto"));
  expect(summary()).toBe("New pane in /repo/proj-1 · Auto backend");
  expect(summaryColor()).toBe(warning);

  // A terminal outside the picked workspace always gets a workspace of its own.
  await press(chip("Terminal"));
  expect(summary()).toBe("New workspace in /repo/proj-1 · Auto backend");
  await press(chip("tmux"));
  expect(summary()).toBe("New tmux workspace in /repo/proj-1");
  await press(chip("herdr-core"));
  expect(summary()).toBe("New tab in proj-1 · herdr-core");
  expect(summaryColor()).toBe(theme.colors.foregroundMuted);
});

it("asks for a folder, then names the backend only when the daemon's answer makes it certain", async () => {
  await mount({ initialWorkspaceId: null, defaultLaunchBackend: "tmux" });
  expect(summary()).toBe("Enter a folder to continue");
  await typeFolder("   ");
  expect(summary()).toBe("Enter a folder to continue");
  await typeFolder("/srv/new");
  expect(summary()).toBe("New tmux pane in /srv/new");
  tree.unmount();

  for (const [health, expected] of [
    [undefined, "New pane in /srv/new"],
    [{ ...backends, mode: "herdr-core" as const }, "New herdr-core pane in /srv/new"],
    [{ ...backends, tmux: { ...backends.tmux, available: false } }, "New herdr-core pane in /srv/new"],
  ] as const) {
    await mount({ initialWorkspaceId: null, backends: health });
    await typeFolder("/srv/new");
    expect(summary()).toBe(expected);
    tree.unmount();
  }
  await mount({ initialWorkspaceId: null });
  await typeFolder("~/code");
  expect(summary()).toBe("New pane in ~/code · Auto backend");
  // Another user's home is not `~` on the daemon.
  await typeFolder("/home/alice/code");
  expect(summary()).toBe("New pane in /home/alice/code · Auto backend");
});

it("asks for a workspace when one must be chosen, and gives the reason in the footer when Start is off", async () => {
  await mount({
    initialWorkspaceId: null,
    initialTarget: { kind: "choose", workspaceIds: ["hc:ws:1"], title: "proj", sharedFolder: null },
    workspaces: [workspace(1), workspace(2, { remoteMachines: ["box"] })],
  });
  expect(summary()).toBe("Pick a workspace above, or New folder…");

  await press(labelled(/^proj-2, box/)[0]!);
  const alert = all((props) => props.accessibilityRole === "alert", footer());
  expect(alert).toHaveLength(1);
  expect(summary()).toContain("This workspace runs on box");
  expect(summary()).not.toContain("New tab");
  expect(ofType("Button")[0]!.props.disabled).toBe(true);
});

it("asks for a pick, and starts nothing, when the picked workspace is gone", async () => {
  const update = await mount();
  expect(summary()).toBe("New tab in proj-1 · herdr-core");
  expect(ofType("Button")[0]!.props.disabled).toBe(false);
  update({ workspaces: [workspace(2)] });
  expect(summary()).toBe("Pick a workspace above, or New folder…");
  expect(ofType("Button")[0]!.props).toMatchObject({ label: "Choose a workspace", disabled: true });
});

it("opens one option at a time", async () => {
  await mount();
  const expanded = () => all((props) => "aria-expanded" in props && props["aria-expanded"] === true).map((node) => String(node.props.accessibilityLabel).split(",")[0]);
  expect(expanded()).toEqual([]);
  for (const name of ["Session", "Model and mode", "Backend", "Session", "Backend", "Model and mode"]) {
    await press(labelled(new RegExp(`^${name}, `))[0]!);
    expect(expanded()).toEqual([name]);
  }
  await press(labelled(/^Model and mode, /)[0]!);
  expect(expanded()).toEqual([]);
});

it("keeps New folder… under the workspace list, in its radio group, with many workspaces and while filtering", async () => {
  await mount({ workspaces: Array.from({ length: 12 }, (_, index) => workspace(index + 1)) });
  const group = () => all((props) => props.accessibilityRole === "radiogroup" && props.accessibilityLabel === "In")[0]!;
  const list = () => ofType("ScrollView", group())[0]!;
  const check = () => {
    expect(labelled(/^New folder…$/)).toHaveLength(1);
    expect(all((props) => props.accessibilityLabel === "New folder…", group())).toHaveLength(1);
    expect(all((props) => props.accessibilityLabel === "New folder…", list())).toEqual([]);
  };
  check();
  const filter = all((props) => props.accessibilityLabel === "Filter workspaces")[0]!;
  await act(async () => { filter.props.onChangeText("proj-11"); });
  expect(all((props) => props.accessibilityRole === "radio", list())).toHaveLength(1);
  check();
  await act(async () => { filter.props.onChangeText("nothing-like-this"); });
  expect(collectText(list()).join("")).toBe("No workspaces match “nothing-like-this”.");
  check();

  await press(labelled(/^New folder…$/)[0]!);
  expect(ofType("FolderField")).toHaveLength(1);
  expect(ofType("FolderField", group())).toEqual([]);
});

it("draws the workspace path muted and the selected workspace's name in the normal foreground", async () => {
  await mount();
  const row = labelled(/^proj-1, /)[0]!;
  expect(row.props.accessibilityState).toMatchObject({ checked: true });
  const text = (value: string) => all((props, type) => type === "Text" && props.children === value, row)[0]!;
  expect(style(text("/repo/proj-1")).color).toBe(theme.colors.foregroundMuted);
  expect(style(text("proj-1")).color).toBe(theme.colors.foreground);
  expect(style(text("herdr-core")).color).toBe(theme.colors.foregroundMuted);
});
