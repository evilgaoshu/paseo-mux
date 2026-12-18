import type { PluginServerContext } from "@getpaseo/plugin/server";
import { describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import { harnesses } from "../server/harness/registry.js";
import { muxSettings } from "../shared/settings.js";

describe("Pi cutover", () => {
  it.each([
    [{}, true],
    [{ enableOmp: true }, true],
    [{ enableOmp: false }, false],
    [{ enableOmp: false, enablePi: true }, true],
    [{ enableOmp: true, enablePi: false }, false],
  ])("resolves stored settings %j to enablePi=%s", (stored, enabled) => {
    // A setting stored by 0.3 still parses; its retired shell-input keys are dropped.
    const values = muxSettings.schema.parse({ ...stored, allowShell: true, allowShellEpoch: 123 });
    expect(values).toMatchObject({ enablePi: enabled });
    expect(values).not.toHaveProperty("allowShell");
    expect(values).not.toHaveProperty("enableOmp");
    expect(muxSettings.schema.parse(values)).toEqual(values);
  });

  it("registers Pi, Claude Code, Codex, Antigravity and Generic with the Pi picker icon and no retired provider", () => {
    const registerProvider = vi.fn();
    const stop = contribute({
      registerProvider,
      registerSettings: () => ({ subscribe: () => () => {} }),
      handle: vi.fn(),
      addHook: vi.fn(),
    } as unknown as PluginServerContext);
    try {
      expect(registerProvider.mock.calls.map(([provider]) => provider.id)).toEqual([
        "mux-pi",
        "mux-claude",
        "mux-codex",
        "mux-agy",
        "mux-generic",
      ]);
      expect(registerProvider.mock.calls[0][0]).toMatchObject({ label: "Pi (Mux)", icon: "assets/pi-mux.svg" });
      expect(harnesses.find((adapter) => adapter.id === "omp")).toBeUndefined();
    } finally {
      stop();
    }
  });
});
