import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHAT_CURRENT_OPEN_RPC_NAME, CHAT_CURRENT_RPC_NAME } from "../shared/persisted-names.js";
import { renderTree, type MountedTree } from "./support/react-test-harness.js";

const checkRpc = vi.fn();
const openRpc = vi.fn();
const toastError = vi.fn();
let outcome: "active" | "readonly" | null = "readonly";
let liveMux = true;
let foreground = true;

vi.mock("@getpaseo/plugin/client", () => ({
  useAgent: () => liveMux,
  useRpc: (contract: { name: string }) =>
    contract.name === CHAT_CURRENT_RPC_NAME ? checkRpc : contract.name === CHAT_CURRENT_OPEN_RPC_NAME ? openRpc : undefined,
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({ ComposerPill: "ComposerPill" }));
vi.mock("../client/home.js", () => ({
  selectIsLiveMuxAgent: () => true,
  useMuxAgentDetail: () => ({ muxMeta: { outcome } }),
  useOptionalToast: () => ({ error: toastError, show: vi.fn() }),
}));
vi.mock("../client/helpers.js", () => ({
  OVERVIEW_SCREEN_ID: "overview",
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));
vi.mock("../client/shortcuts.js", () => ({ nextJumpNonce: () => "nonce-1" }));
vi.mock("../client/ui/base-hooks.js", () => ({ useAppForeground: () => foreground }));

const modulePath = "../client/current-chat-pill.js";
let tree: MountedTree | undefined;
const openScreen = vi.fn();

async function mount(agentId = "old") {
  const { MuxCurrentChatPill } = (await import(modulePath)) as { MuxCurrentChatPill: (props: Record<string, unknown>) => null };
  const element = (id: string) => createElement(MuxCurrentChatPill, { agentId: id, workspaceId: "ws", openScreen });
  tree = renderTree(element(agentId));
  await settle();
  return { rerender: (id: string) => tree!.rerender(element(id)) };
}
const settle = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const pill = () => tree!.root.findAll((node) => (node.type as unknown) === "ComposerPill")[0]?.props as
  { label: string; disabled: boolean; onPress: () => void } | undefined;
const press = async (times = 1) => {
  const { onPress } = pill()!;
  await act(async () => { for (let i = 0; i < times; i++) onPress(); });
};

describe("MuxCurrentChatPill (#585)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    for (const mock of [checkRpc, openRpc, toastError, openScreen]) mock.mockReset();
    checkRpc.mockResolvedValue({ harness: "Claude Code", reason: null });
    openRpc.mockResolvedValue({ agentId: "new", reason: null });
    outcome = "readonly";
    liveMux = true;
    foreground = true;
  });
  afterEach(() => {
    tree?.unmount();
    tree = undefined;
    vi.useRealTimers();
  });

  it("shows in a read-only chat and asks nothing in any other chat", async () => {
    await mount();
    expect(pill()).toMatchObject({ label: "Open current chat", disabled: false });
    tree!.unmount();
    checkRpc.mockClear();

    for (const other of ["active", null] as const) {
      outcome = other;
      await mount();
      expect(pill()).toBeUndefined();
      tree!.unmount();
    }
    outcome = "readonly";
    liveMux = false;
    await mount();
    expect(pill()).toBeUndefined();
    expect(checkRpc).not.toHaveBeenCalled();
  });

  it("follows the pane: hidden while nothing runs there or the check fails, back once an agent does", async () => {
    checkRpc.mockResolvedValueOnce({ harness: null, reason: "unavailable" });
    await mount();
    expect(pill()).toBeUndefined();
    await settle(5_000);
    expect(pill()).toBeDefined();
    checkRpc.mockRejectedValueOnce(new Error("unknown RPC"));
    await settle(5_000);
    expect(pill()).toBeUndefined();
    await settle(5_000);
    expect(pill()).toBeDefined();
  });

  it("does not check in the background or after it is gone", async () => {
    foreground = false;
    await mount();
    await settle(20_000);
    expect(checkRpc).not.toHaveBeenCalled();
    tree!.unmount();
    foreground = true;
    await mount();
    tree!.unmount();
    checkRpc.mockClear();
    await settle(20_000);
    expect(checkRpc).not.toHaveBeenCalled();
  });

  it("opens the chat the server names, once for a double click", async () => {
    let resolve!: (value: unknown) => void;
    openRpc.mockReturnValue(new Promise((done) => { resolve = done; }));
    await mount();
    await press(2);
    expect(openRpc).toHaveBeenCalledExactlyOnceWith({ agentId: "old" });
    expect(pill()).toMatchObject({ label: "Opening…", disabled: true });
    resolve({ agentId: "new", reason: null });
    await settle();
    expect(openScreen).toHaveBeenCalledExactlyOnceWith({ screenId: "overview", params: { openAgentId: "new", jump: "nonce-1" } });
    expect(toastError).not.toHaveBeenCalled();
  });

  it("says why nothing opened, and can be pressed again after a failure", async () => {
    await mount();
    openRpc.mockRejectedValueOnce(new Error("boom"));
    await press();
    expect(toastError).toHaveBeenLastCalledWith("Couldn't open the current chat: boom");
    expect(pill()).toMatchObject({ disabled: false });

    openRpc.mockResolvedValueOnce({ agentId: null, reason: "unavailable" });
    await press();
    expect(toastError).toHaveBeenLastCalledWith("This pane no longer runs an agent to continue with.");
    expect(pill()).toBeUndefined();
    expect(openScreen).not.toHaveBeenCalled();
  });

  it("does not navigate when the user left the chat while it was opening", async () => {
    let resolve!: (value: unknown) => void;
    openRpc.mockReturnValue(new Promise((done) => { resolve = done; }));
    const { rerender } = await mount();
    await press();
    rerender("another");
    resolve({ agentId: "new", reason: null });
    await settle();
    expect(openScreen).not.toHaveBeenCalled();
  });
});
