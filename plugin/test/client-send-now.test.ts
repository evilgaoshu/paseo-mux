import { act, createElement } from "react";
import type { PluginTheme } from "@getpaseo/plugin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderTree, type MountedTree } from "./support/react-test-harness.js";

const sendRpc = vi.fn();
const toastError = vi.fn();

vi.mock("react-native", () => ({ Pressable: "Pressable", Text: "Text", View: "View" }));
vi.mock("@getpaseo/plugin/client", () => ({ useRpc: () => sendRpc }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: "Icon", useToast: () => ({ error: toastError, show: vi.fn() }) }));
vi.mock("../client/ui/styles.js", () => ({ HIT: 44, SPACE: { xs: 4, md: 12 }, paletteFor: () => ({}) }));

const modulePath = "../client/send-now-action.js";
let tree: MountedTree | undefined;
type ButtonProps = { accessibilityState: { busy: boolean }; disabled: boolean; accessibilityLabel: string; onPress: () => void };
const button = () => tree!.root.findAll((node) => (node.type as unknown) === "Pressable")[0]!.props as ButtonProps;

async function mount() {
  const { SendNowAction } = (await import(modulePath)) as { SendNowAction: (props: Record<string, unknown>) => null };
  tree = renderTree(createElement(SendNowAction, { agentId: "a1", theme: { colors: {} } as PluginTheme, compact: true }));
}

describe("Send now button", () => {
  beforeEach(() => {
    sendRpc.mockReset();
    toastError.mockReset();
  });
  afterEach(() => {
    tree?.unmount();
    tree = undefined;
  });

  it("sends once however often it is pressed, and is busy meanwhile", async () => {
    let finish!: (value: unknown) => void;
    sendRpc.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    await mount();
    const { onPress } = button();
    await act(async () => { onPress(); onPress(); });
    expect(sendRpc.mock.calls).toEqual([[{ agentId: "a1" }]]);
    expect(button()).toMatchObject({ disabled: true, accessibilityState: { busy: true } });
    expect(button().accessibilityLabel).toContain("interrupt the current reply");
    await act(async () => { finish({ result: "sent" }); });
    expect(button().disabled).toBe(false);
    expect(toastError).not.toHaveBeenCalled();
  });

  it.each([
    [{ result: "refused", reason: "No turn is running." }, "Nothing was sent. No turn is running."],
    [{ result: "uncertain", reason: "Check the terminal." }, "Check the terminal."],
    [null, "Send now may not have gone through. Check the terminal."],
  ])("reports %o", async (reply, message) => {
    if (reply) sendRpc.mockResolvedValue(reply);
    else sendRpc.mockRejectedValue(new Error("rpc"));
    await mount();
    await act(async () => { button().onPress(); });
    expect(toastError).toHaveBeenCalledWith(message);
  });
});
