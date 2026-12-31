import { act, createElement } from "react";
import type { PluginTheme } from "@getpaseo/plugin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderTree, type MountedTree } from "./support/react-test-harness.js";

const getGoal = vi.fn();
const send = vi.fn();
const toastError = vi.fn();
let meta: Record<string, unknown> = {};

vi.mock("react-native", () => ({ Pressable: "Pressable", Text: "Text", View: "View" }));
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: () => getGoal,
  useAgent: () => "running:",
  usePaseo: () => ({ agents: { ref: (agentId: string) => ({ send: (...args: unknown[]) => send(agentId, ...args) }) } }),
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  ComposerPill: "ComposerPill", Icon: "Icon", ScrollView: "ScrollView", useToast: () => ({ error: toastError, show: vi.fn() }),
}));
vi.mock("../client/home.js", () => ({ selectIsLiveMuxAgent: () => true, useMuxAgentDetail: () => ({ muxMeta: meta }) }));
vi.mock("../client/ui/styles.js", () => ({ HIT: 44, SPACE: { xs: 4, sm: 8, md: 12 }, paletteFor: () => ({}) }));

const modulePath = "../client/goal-pill.js";
const theme = { colors: {} } as PluginTheme;
const goal = { status: "active", condition: "tests pass", checks: 1, clearCommand: "/goal clear" };
let tree: MountedTree | undefined;
type ButtonProps = { disabled: boolean; onPress: () => void };
const button = () => tree!.root.findAll((node) => (node.type as unknown) === "Pressable")[0]?.props as ButtonProps;
const text = () => tree!.root.findAll((node) => (node.type as unknown) === "Text").map((node) => node.props.children).join("\n");

async function mount(name: "GoalPopover" | "MuxGoalPill" = "GoalPopover") {
  const module = (await import(modulePath)) as Record<string, (props: Record<string, unknown>) => null>;
  await act(async () => {
    tree = renderTree(createElement(module[name]!, { agentId: "a1", theme, layout: { compact: false }, openPopover: vi.fn() }));
  });
}

describe("goal pill", () => {
  beforeEach(() => {
    getGoal.mockReset().mockResolvedValue(goal);
    send.mockReset().mockResolvedValue(undefined);
    toastError.mockReset();
    meta = { goalStatus: "active", terminalOverlay: "closed", outcome: "active" };
  });
  afterEach(() => {
    tree?.unmount();
    tree = undefined;
  });

  it("shows only while the agent has a goal", async () => {
    meta = { goalStatus: null };
    await mount("MuxGoalPill");
    expect(tree!.root.findAll((node) => (node.type as unknown) === "ComposerPill")).toEqual([]);
    tree!.unmount();
    meta = { goalStatus: "limited" };
    await mount("MuxGoalPill");
    expect(tree!.root.findAll((node) => (node.type as unknown) === "ComposerPill")[0]!.props.label).toBe("Goal limit reached");
  });

  it("clears with one steer however often it is pressed, and does not claim it cleared", async () => {
    await mount();
    expect(text()).toContain("tests pass");
    const { onPress } = button();
    await act(async () => { onPress(); onPress(); });
    expect(send.mock.calls).toEqual([["a1", "/goal clear", { activeTurnBehavior: "steer" }]]);
    expect(button().disabled).toBe(true);
    expect(text()).toContain("stays shown until the terminal confirms it");
  });

  it("sends nothing when a card appeared since the popover loaded", async () => {
    await mount();
    getGoal.mockResolvedValue({ ...goal, unavailable: "A question or approval is waiting." });
    await act(async () => { button().onPress(); });
    expect(send).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledWith("Nothing was sent. A question or approval is waiting.");
    expect(button().disabled).toBe(true);
  });

  it.each([
    ["a panel", { terminalOverlay: "unknown" }],
    ["a read-only chat", { outcome: "readonly" }],
  ])("is off with %s", async (_name, over) => {
    meta = { ...meta, ...over };
    await mount();
    expect(button().disabled).toBe(true);
  });

  it("shows a refusal as an error", async () => {
    send.mockRejectedValue(new Error("Agent refused the message"));
    await mount();
    await act(async () => { button().onPress(); });
    expect(toastError).toHaveBeenCalledWith("The goal was not cleared: Agent refused the message");
  });
});
