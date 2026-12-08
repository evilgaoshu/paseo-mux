import { readFile } from "node:fs/promises";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import { PaseoHost, type PermissionResponder } from "../server/host.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("index.server.ts lifecycle hooks", () => {
  it("registers addHook (no deprecated server.on) for open/permission/turn/create and captures PaseoHost early", async () => {
    const captureSpy = vi.spyOn(PaseoHost.prototype, "capture");
    const hooks = new Map<string, (payload: unknown, context: { paseo: PermissionResponder; signal: AbortSignal }) => Promise<unknown>>();
    const addHook = vi.fn((name: string, handler: (payload: unknown, context: { paseo: PermissionResponder; signal: AbortSignal }) => Promise<unknown>) => {
      hooks.set(name, handler);
      return () => {};
    });

    // Deliberately omit `on` so any accidental call to deprecated `server.on` fails immediately.
    const stop = contribute({
      registerProvider: vi.fn(),
      registerSettings: () => ({ subscribe: () => () => {} }),
      handle: vi.fn(),
      addHook,
    } as unknown as PluginServerContext);

    try {
      expect([...hooks.keys()]).toEqual([
        "agent.open.before",
        "agent.permission.before",
        "agent.turn.before",
        "agent.create.after",
      ]);

      const fakePaseo = {
        agents: {
          ref: () => ({ respondToPermission: async () => {} }),
        },
      } satisfies PermissionResponder;
      const signal = new AbortController().signal;

      const openRequest = {
        agentId: "agent-1",
        workspaceId: "ws-1",
        provider: "mux-claude",
        cwd: "/tmp/work",
        reason: "create",
        purpose: "interactive",
        title: null,
        background: false,
        labels: {},
        metadata: {},
        tools: [],
        env: {},
        mcpServers: {},
      };

      const returned = await hooks.get("agent.open.before")!({ request: openRequest }, { paseo: fakePaseo, signal });
      expect(returned).toBe(openRequest);
      expect(captureSpy).toHaveBeenCalledTimes(1);
      expect(captureSpy).toHaveBeenLastCalledWith(fakePaseo);

      for (const name of ["agent.permission.before", "agent.turn.before", "agent.create.after"] as const) {
        const result = await hooks.get(name)!({}, { paseo: fakePaseo, signal });
        expect(result).toBeUndefined();
      }
      expect(captureSpy).toHaveBeenCalledTimes(4);
    } finally {
      stop();
    }
  });

  it("contains no deprecated server.on calls in index.server.ts", async () => {
    const source = await readFile(new URL("../index.server.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/\bserver\.on\s*\(/);
  });
});
