import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import { PaseoHost, type PermissionResponder } from "../server/host.js";

afterEach(() => {
  vi.restoreAllMocks();
});

type HookHandler = (payload: unknown, context: { paseo: PermissionResponder; signal: AbortSignal }) => Promise<unknown> | unknown;

const fakePaseo = {
  agents: {
    ref: () => ({ respondToPermission: async () => {} }),
  },
} satisfies PermissionResponder;
const signal = new AbortController().signal;

function contributeWith(lifecycle: Record<string, unknown>) {
  const rpcs: HookHandler[] = [];
  const stop = contribute({
    registerProvider: vi.fn(),
    registerSettings: () => ({ subscribe: () => () => {} }),
    handle: vi.fn((_contract: unknown, handler: HookHandler) => { rpcs.push(handler); }),
    ...lifecycle,
  } as unknown as PluginServerContext);
  return { rpcs, stop };
}

describe("index.server.ts lifecycle hooks", () => {
  it("captures PaseoHost from non-blocking addHook hooks only (no waiting agent.open.before, no server.on)", async () => {
    const captureSpy = vi.spyOn(PaseoHost.prototype, "capture");
    const noteArchivedSpy = vi.spyOn(PaseoHost.prototype, "noteArchived");
    const handlers = new Map<string, HookHandler>();
    const on = vi.fn();
    const { stop } = contributeWith({
      addHook: vi.fn((name: string, handler: HookHandler) => { handlers.set(name, handler); return () => {}; }),
      on,
    });
    try {
      expect([...handlers.keys()]).toEqual([
        "agent.permission.before",
        "agent.turn.before",
        "agent.create.after",
        "agent.archive.after",
      ]);
      expect(on).not.toHaveBeenCalled();
      for (const [name, handler] of handlers) {
        const payload = name === "agent.archive.after" ? { agent: { id: "archived-1" } } : {};
        expect(await handler(payload, { paseo: fakePaseo, signal })).toBeUndefined();
      }
      expect(captureSpy).toHaveBeenCalledTimes(4);
      expect(captureSpy).toHaveBeenLastCalledWith(fakePaseo);
      expect(noteArchivedSpy).toHaveBeenCalledWith("archived-1");
    } finally {
      stop();
    }
  });

  it("falls back to the legacy server.on names on a host without addHook (Paseo < 0.20)", async () => {
    const captureSpy = vi.spyOn(PaseoHost.prototype, "capture");
    const noteArchivedSpy = vi.spyOn(PaseoHost.prototype, "noteArchived");
    const handlers = new Map<string, HookHandler>();
    const { stop } = contributeWith({
      on: vi.fn((name: string, handler: HookHandler) => { handlers.set(name, handler); return () => {}; }),
    });
    try {
      expect([...handlers.keys()]).toEqual([
        "agent.permission_requested",
        "agent.turn_started",
        "agent.created",
        "agent.archived",
      ]);
      await handlers.get("agent.created")!({}, { paseo: fakePaseo, signal });
      expect(captureSpy).toHaveBeenLastCalledWith(fakePaseo);
      await handlers.get("agent.archived")!({ agent: { id: "legacy-arch-1" } }, { paseo: fakePaseo, signal });
      expect(noteArchivedSpy).toHaveBeenCalledWith("legacy-arch-1");
    } finally {
      stop();
    }
  });

  it("captures PaseoHost from management RPC calls too", async () => {
    const captureSpy = vi.spyOn(PaseoHost.prototype, "capture");
    const { rpcs, stop } = contributeWith({ addHook: vi.fn(() => () => {}) });
    try {
      expect(rpcs.length).toBeGreaterThan(0);
      const target = rpcs[0]!;
      await Promise.resolve(target({}, { paseo: fakePaseo, signal })).catch(() => {});
      expect(captureSpy).toHaveBeenCalledWith(fakePaseo);
    } finally {
      stop();
    }
  });
});
