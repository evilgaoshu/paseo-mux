import { createElement } from "react";
import type { ReactTestInstance } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PastSessionRow, PastSessionsResult } from "../shared/past-sessions.js";
import { act, collectText, type MountedTree, renderTree } from "./support/react-test-harness.js";

const listSessions = vi.fn<(input: { provider: string; cwd: string }) => Promise<PastSessionsResult>>();
const chatReady = vi.fn(async (_input: object) => ({ flushed: 1 }));
const createAgent = vi.fn(async (_input: { title: string; config: Record<string, unknown> }) => ({ id: "chat-1" }));
const openWorkspace = vi.fn(async (_cwd: string) => ({ id: "ws", agents: { create: createAgent } }));

vi.mock("react-native", () => ({ Pressable: "Pressable", ScrollView: "ScrollView", Text: "Text", View: "View", ActivityIndicator: "ActivityIndicator" }));
vi.mock("@getpaseo/plugin/client", () => ({
  usePaseo: () => ({ workspaces: { open: openWorkspace } }),
  useRpc: (rpc: { name: string }) => (rpc.name === "mux.sessions.list" ? listSessions : rpc.name === "mux.chat.ready" ? chatReady : vi.fn(async () => ({}))),
}));
vi.mock("@getpaseo/plugin/client/ui", () => {
  const Modal = Object.assign(({ children }: { children?: unknown }) => children, { Content: "ModalContent" });
  return { Icon: "Icon", Modal, TextInput: "TextInput", useToast: () => ({ show: vi.fn(), error: vi.fn() }) };
});
vi.mock("@tanstack/react-query", () => ({
  useMutation: (options: { mutationFn(): Promise<unknown>; onSuccess(result: unknown): void }) => ({
    isPending: false, error: null,
    mutate: (_input: undefined, call: { onSuccess(result: unknown): void }) => void options.mutationFn().then((result) => { options.onSuccess(result); call.onSuccess(result); }),
  }),
  useIsMutating: () => 0,
}));
vi.mock("../client/folder-field.js", () => ({ FolderField: "FolderField" }));
vi.mock("../client/ui/hooks.js", () => ({ useResolveHome: () => async (path: string) => path }));
vi.mock("../client/ui/primitives.js", () => ({ Button: "Button", Chip: "Chip", ErrorText: "ErrorText", SheetSection: "SheetSection" }));

const session = (n: number, over: Partial<PastSessionRow> = {}): PastSessionRow => ({
  id: `id-${n}`, title: `Session ${n}`, updatedAt: new Date(Date.now() - n * 3_600_000).toISOString(), use: "free", refusal: null, pane: null, ...over,
});
const theme = { colors: new Proxy({}, { get: () => "#fff" }) };
const styles = new Proxy({}, { get: () => ({}) });
const navigation = { openAgent: vi.fn(), openWorkspace: vi.fn() };
const onClose = vi.fn();
let tree: MountedTree;

async function mount(workspaceId: string | null = "ws1") {
  const modPath = "../client/ui/new-sheet.js";
  const { NewSheet } = (await import(modPath)) as { NewSheet: unknown };
  tree = renderTree(createElement(NewSheet as never, {
    open: true, initialWorkspaceId: workspaceId, onClose, theme, styles, navigation, onChanged: vi.fn(),
    workspaces: [{ id: "ws1", number: 1, label: "proj", cwd: "/repo/proj", remoteMachines: [] }, { id: "hc:m/ws", number: 2, label: "far", cwd: "/far", remoteMachines: ["m"] }],
    launchAgents: [{ id: "claude", provider: "mux-claude", label: "Claude Code" }, { id: "pi", provider: "mux-pi", label: "Pi" }],
  } as never));
}
const all = (match: (props: Record<string, unknown>, type: unknown) => boolean): ReactTestInstance[] => tree.root.findAll((node) => typeof node.type === "string" && match(node.props, node.type));
const labelled = (label: RegExp) => all((props) => typeof props.accessibilityLabel === "string" && label.test(props.accessibilityLabel) && "onPress" in props);
const press = async (node: ReactTestInstance) => { await act(async () => { node.props.onPress(); }); };
const row = () => labelled(/^Resume session, /)[0]!;
const button = () => all((_props, type) => type === "Button")[0]!;
const text = () => collectText(tree.root).join("\n");

beforeEach(() => {
  vi.clearAllMocks();
  listSessions.mockResolvedValue({ sessions: [session(1), session(2)], truncated: false, unavailable: null });
});
afterEach(() => tree.unmount());

it("reads nothing until opened, defaults to a new session, and starts one without a resume option", async () => {
  await mount();
  expect(row().props.accessibilityLabel).toBe("Resume session, New session");
  expect(row().props.accessibilityState).toMatchObject({ expanded: false });
  expect(listSessions).not.toHaveBeenCalled();
  expect(button().props.label).toBe("Start Claude Code in proj");
  await press(button());
  expect(createAgent.mock.calls[0]![0].config.options).toEqual({ muxWorkspaceId: "ws1" });
  expect(chatReady).not.toHaveBeenCalled();
});

it("lists the folder's sessions with a relative time and sends only the picked id", async () => {
  await mount();
  await press(row());
  expect(listSessions).toHaveBeenCalledExactlyOnceWith({ provider: "mux-claude", cwd: "/repo/proj" });
  await press(labelled(/^Session 2, 2h ago$/)[0]!);
  expect(row().props.accessibilityLabel).toBe("Resume session, Session 2");
  expect(row().props.accessibilityState).toMatchObject({ expanded: false });
  expect(text()).toMatch(/Agent options you set below apply to it/);
  expect(button().props.label).toBe("Resume Claude Code in proj");
  await press(button());
  const created = createAgent.mock.calls[0]![0];
  expect(created.config.options).toEqual({ muxWorkspaceId: "ws1", muxResume: "id-2" });
  // The session's title is not stored as the chat's name.
  expect(JSON.stringify(created)).not.toContain("Session 2");
  expect(chatReady).toHaveBeenCalledExactlyOnceWith({ agentId: "chat-1" });
  expect(navigation.openAgent).toHaveBeenCalledWith({ agentId: "chat-1" });
});

it("goes back to a new session, and drops the pick with the agent or folder", async () => {
  await mount();
  await press(row());
  await press(labelled(/^Session 1,/)[0]!);
  await press(all((props, type) => type === "Chip" && props.label === "Pi")[0]!);
  expect(row().props.accessibilityLabel).toBe("Resume session, New session");
  await press(button());
  expect(createAgent.mock.calls[0]![0].config.options).toEqual({ muxWorkspaceId: "ws1" });

  await press(all((props, type) => type === "Chip" && props.label === "Claude Code")[0]!);
  await press(row());
  expect(listSessions).toHaveBeenCalledTimes(2); // read again on every opening
  await press(labelled(/^New session$/)[0]!);
  expect(row().props.accessibilityLabel).toBe("Resume session, New session");
});

it("opens the chat of a session that is already open instead of resuming it", async () => {
  listSessions.mockResolvedValue({ truncated: false, unavailable: null, sessions: [
    session(1, { use: "running", refusal: "Open there.", pane: { terminalId: "t1", paneId: "p1", cwd: "/repo/proj", agentId: "chat-9" } }),
    session(2, { use: "running", refusal: "Open there.", pane: { terminalId: "t2", paneId: "p2", cwd: "/repo/proj", agentId: null } }),
    session(3, { use: "running", refusal: "Open elsewhere." }),
    session(4, { use: "unknown", refusal: "Can't tell." }),
  ] });
  await mount();
  await press(row());
  expect(labelled(/^Session 3, 3h ago · Already open$/)[0]!.props.disabled).toBe(true);
  expect(labelled(/^Session 4, 4h ago · May be open$/)[0]!.props.disabled).toBe(true);
  expect(text().match(/Open there\./g)).toHaveLength(1);
  expect(text()).toContain("Can't tell.");

  await press(labelled(/^Session 1, .*open its chat$/)[0]!);
  expect(navigation.openAgent).toHaveBeenLastCalledWith({ agentId: "chat-9" });
  expect(createAgent).not.toHaveBeenCalled();
  await press(labelled(/^Session 2, .*open its chat$/)[0]!);
  expect(createAgent.mock.calls[0]![0].config.options).toEqual({ muxBind: { terminalId: "t2", paneId: "p2" } });
  expect(JSON.stringify(createAgent.mock.calls)).not.toContain("Session 2");
  expect(onClose).toHaveBeenCalledTimes(2);
});

it("explains an empty, unavailable, failed or shortened list", async () => {
  await mount();
  for (const [result, expected] of [
    [{ sessions: [], truncated: false, unavailable: null }, /No saved Claude Code sessions found/],
    [{ sessions: [], truncated: false, unavailable: "Install the helper." }, /^Install the helper\.$/m],
    [{ sessions: [session(1)], truncated: true, unavailable: null }, /Only the most recent sessions/],
  ] as const) {
    listSessions.mockResolvedValueOnce(result as never);
    await press(row());
    expect(text()).toMatch(expected);
    await press(row());
  }
  listSessions.mockRejectedValueOnce(new Error("offline"));
  await press(row());
  expect(text()).toMatch(/Could not load the sessions: offline/);
});

it("is not offered for a terminal, a remote workspace, or before a folder is entered", async () => {
  await mount(null);
  expect(labelled(/^Resume session/)).toEqual([]);
  await act(async () => { all((_props, type) => type === "FolderField")[0]!.props.onChangeText("~/code"); });
  await press(row());
  expect(listSessions).toHaveBeenCalledExactlyOnceWith({ provider: "mux-claude", cwd: "~/code" });
  await press(all((props, type) => type === "Chip" && props.label === "Terminal")[0]!);
  expect(labelled(/^Resume session/)).toEqual([]);
  tree.unmount();
  await mount("hc:m/ws");
  await press(all((props, type) => type === "Chip" && props.label === "Claude Code")[0]!);
  expect(labelled(/^Resume session/)).toEqual([]);
});
