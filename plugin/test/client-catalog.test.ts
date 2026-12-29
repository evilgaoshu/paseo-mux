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
  const handlers = new Set<() => void>();
  const subscribe = vi.fn((handler: () => void) => {
    handlers.add(handler);
    return () => { handlers.delete(handler); };
  });
  const { observe: follow, watch } = createCatalogFollower(
    { providers: { listModels, refresh, subscribe } } as never,
    { now: () => clock, minIntervalMs: 60_000 },
  );
  return {
    follow, watch, listModels, refresh, handlers, subscribe,
    advance: (ms: number) => { clock += ms; },
    /** The daemon restarted: Paseo's list is back to what the CLI offers. */
    restart: () => { models = initial; },
    announce: () => { for (const handler of handlers) handler(); },
  };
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
    const { observe: follow } = createCatalogFollower({
      providers: {
        listModels: async () => {
          throw new Error("offline");
        },
        refresh: vi.fn(),
      },
    } as never);
    await expect(follow(chat("p/a"))).resolves.toBeUndefined();
  });

  const listed = [{ id: "opus" }];
  const withObserved = [...listed, { id: "claude-opus-5-6", thinkingOptions: [{ id: "high" }] }];
  const opusChat = () => chat("claude-opus-5-6", "mux-claude", "high");
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("refreshes again for an open chat when a daemon restart dropped its model", async () => {
    const { watch, refresh, advance, restart, announce, handlers } = rig(listed, withObserved);
    const stop = watch(opusChat());
    await settle();
    expect(refresh).toHaveBeenCalledTimes(1);

    // An announcement that changes nothing for this chat costs no refresh.
    advance(120_000);
    announce();
    await settle();
    expect(refresh).toHaveBeenCalledTimes(1);

    restart();
    announce();
    announce();
    await settle();
    expect(refresh).toHaveBeenCalledTimes(2);

    stop();
    expect(handlers.size).toBe(0);
  });

  it("does not trust an old list when the restart was never announced", async () => {
    const { follow, refresh, advance, restart } = rig(listed, withObserved);
    await follow(opusChat());
    restart();
    advance(120_000);
    await follow(opusChat());
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("refreshes right away when a restart drops a model it had just listed", async () => {
    const { watch, refresh, advance, restart, announce } = rig(listed, withObserved);
    watch(opusChat());
    await settle();

    advance(5_000);
    restart();
    announce();
    await settle();
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("reads again after a change that arrived while a check was still reading", async () => {
    const { watch, listModels, refresh, restart, announce } = rig(listed, withObserved);
    const answer = listModels.getMockImplementation()!;
    let release = () => {};
    listModels.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return { models: withObserved };
    });
    watch(opusChat());
    await settle();

    restart();
    announce();
    listModels.mockImplementation(answer);
    release();
    await settle();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("notices a model that appears without an announcement, without another refresh", async () => {
    const { follow, refresh, listModels } = rig(listed, listed);
    await follow(opusChat());
    listModels.mockClear();
    listModels.mockImplementation(async () => ({ models: withObserved }));
    await follow(opusChat());
    expect(listModels).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("does not loop when a refresh slower than the cooldown never lists the model", async () => {
    const { watch, refresh, advance, announce } = rig(listed, listed);
    refresh.mockImplementation(async () => {
      // Stop a regression after a few rounds, so it fails instead of hanging.
      if (refresh.mock.calls.length < 5) announce();
      advance(90_000);
      return {};
    });
    watch(opusChat());
    await settle();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("works when subscribing to the change event fails", async () => {
    const { watch, refresh, subscribe } = rig(listed, withObserved);
    subscribe.mockImplementationOnce(() => { throw new Error("unsupported"); });
    watch(opusChat());
    await settle();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("stops rechecking a chat after its cleanup, and unsubscribes after the last one", async () => {
    const { watch, refresh, restart, announce, handlers } = rig(listed, withObserved);
    const stopOpus = watch(opusChat());
    const stopOther = watch(chat("opus", "mux-claude"));
    await settle();
    expect(refresh).toHaveBeenCalledTimes(1);

    stopOpus();
    restart();
    announce();
    await settle();
    expect(refresh).toHaveBeenCalledTimes(1);
    stopOther();
    expect(handlers.size).toBe(0);
  });

  it("checks every chat when two on one provider open together", async () => {
    const { follow, refresh } = rig(listed, withObserved);
    await Promise.all([follow(chat("opus", "mux-claude")), follow(opusChat())]);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
