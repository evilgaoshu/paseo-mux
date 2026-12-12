import { readFileSync } from "node:fs";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { assertPluginCompatibility, validatePluginRequirements } from "@getpaseo/protocol/plugin-requirements";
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

describe("paseo-plugin.json requirements", () => {
  it("declares valid daemon and app semver requirements matching current Paseo SDK usage", () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../paseo-plugin.json", import.meta.url), "utf8"),
    ) as { id: string; requirements?: { paseo?: string; app?: string } };
    expect(manifest.requirements).toEqual({ paseo: ">=0.19.0", app: ">=0.20.0" });
    expect(() => validatePluginRequirements(manifest.requirements)).not.toThrow();
    expect(() => assertPluginCompatibility({ id: manifest.id, requirements: manifest.requirements, version: "0.19.0", runtime: "daemon" })).not.toThrow();
    expect(() => assertPluginCompatibility({ id: manifest.id, requirements: manifest.requirements, version: "0.18.2", runtime: "daemon" })).toThrow();
    expect(() => assertPluginCompatibility({ id: manifest.id, requirements: manifest.requirements, version: "0.20.0", runtime: "app" })).not.toThrow();
    expect(() => assertPluginCompatibility({ id: manifest.id, requirements: manifest.requirements, version: "0.19.3", runtime: "app" })).toThrow();
  });
});
