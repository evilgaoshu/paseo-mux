import { describe, expect, it, vi } from "vitest";
import { createCatalogFollower } from "../client/catalog.js";

interface MockModel {
  id: string;
  aliases?: string[];
  thinkingOptions?: Array<{ id: string }>;
}

function rig(initial: MockModel[], afterRefresh: MockModel[]) {
  let models = initial;
  const listModels = vi.fn(async () => ({ models }));
  const refresh = vi.fn(async () => {
    models = afterRefresh;
    return {};
  });
  let clock = 0;
  const follow = createCatalogFollower(
    { providers: { listModels, refresh } } as never,
    { now: () => clock, minIntervalMs: 60_000 },
  );
  return { follow, listModels, refresh, advance: (ms: number) => { clock += ms; } };
}

const chat = (
  model: string | null,
  provider = "mux-pi",
  thinkingOptionId: string | null = null,
) => ({ provider, runtimeInfo: { model, thinkingOptionId } });

describe("createCatalogFollower", () => {
  it("refreshes any mux-* provider once when a chat's active model isn't in Paseo's list", async () => {
    const { follow, refresh } = rig(
      [{ id: "native-default" }],
      [{ id: "native-default" }, { id: "p/switched", thinkingOptions: [{ id: "medium" }] }],
    );
    await follow(chat("p/switched", "mux-pi", "medium"));
    expect(refresh).toHaveBeenCalledExactlyOnceWith({ providers: ["mux-pi"] });
    await follow(chat("p/switched", "mux-pi", "medium"));
    expect(refresh).toHaveBeenCalledTimes(1);

    // Non-Pi Mux providers also refresh when reporting an unlisted runtime model or thinking level.
    const claudeRig = rig(
      [{ id: "sonnet", thinkingOptions: [{ id: "high" }] }],
      [{ id: "sonnet", thinkingOptions: [{ id: "high" }] }, { id: "claude-opus-4-6", thinkingOptions: [{ id: "max" }] }],
    );
    await claudeRig.follow(chat("claude-opus-4-6", "mux-claude", "max"));
    expect(claudeRig.refresh).toHaveBeenCalledExactlyOnceWith({ providers: ["mux-claude"] });
  });

  it("refreshes when the model exists in Paseo's list but lacks the active thinking option", async () => {
    const { follow, refresh } = rig(
      [{ id: "newapi/deepseek-v4.1-flash" }],
      [{ id: "newapi/deepseek-v4.1-flash", thinkingOptions: [{ id: "medium" }] }],
    );
    await follow(chat("newapi/deepseek-v4.1-flash", "mux-pi", "medium"));
    expect(refresh).toHaveBeenCalledExactlyOnceWith({ providers: ["mux-pi"] });
    await follow(chat("newapi/deepseek-v4.1-flash", "mux-pi", "medium"));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("does nothing for known models (including aliases), native-default, non-mux providers, or chats without a model", async () => {
    const { follow, refresh, listModels } = rig(
      [{ id: "p/known", aliases: ["p/alias"], thinkingOptions: [{ id: "high" }] }],
      [{ id: "p/known", aliases: ["p/alias"], thinkingOptions: [{ id: "high" }] }],
    );
    await follow(chat("p/known", "mux-pi", "high"));
    await follow(chat("p/alias", "mux-pi", "high"));
    await follow(chat("p/known", "mux-pi", "off"));
    await follow(chat("native-default", "mux-pi", "high"));
    await follow(chat("x/y", "claude", "high"));
    await follow(chat(null, "mux-pi", "high"));
    expect(refresh).not.toHaveBeenCalled();
    expect(listModels).toHaveBeenCalledTimes(1);
  });

  it("rate-limits retries for the same missing target while allowing immediate refresh for a new model or thinking target", async () => {
    const { follow, refresh, advance } = rig([{ id: "native-default" }], [{ id: "native-default" }]);
    await Promise.all([follow(chat("p/a", "mux-pi", "medium")), follow(chat("p/a", "mux-pi", "medium"))]);
    expect(refresh).toHaveBeenCalledTimes(1);
    // Same missing target within cooldown is skipped.
    await follow(chat("p/a", "mux-pi", "medium"));
    expect(refresh).toHaveBeenCalledTimes(1);
    // Switching to a new missing target refreshes immediately.
    await follow(chat("p/b", "mux-pi", "high"));
    expect(refresh).toHaveBeenCalledTimes(2);
    // Same target again after cooldown retries once.
    advance(60_000);
    await follow(chat("p/b", "mux-pi", "high"));
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it("swallows SDK failures", async () => {
    const follow = createCatalogFollower({
      providers: {
        listModels: async () => {
          throw new Error("offline");
        },
        refresh: vi.fn(),
      },
    } as never);
    await expect(follow(chat("p/a"))).resolves.toBeUndefined();
  });
});
