import type { PluginServerContext } from "@getpaseo/plugin/server";
import { describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import { getHarness } from "../server/harness/registry.js";
import { herdrSettings } from "../shared/settings.js";

describe("Pi cutover", () => {
  it.each([
    [{}, true],
    [{ enableOmp: true }, true],
    [{ enableOmp: false }, false],
    [{ enableOmp: false, enablePi: true }, true],
    [{ enableOmp: true, enablePi: false }, false],
  ])("resolves stored settings %j to enablePi=%s", (stored, enabled) => {
    const values = herdrSettings.schema.parse({ ...stored, allowShell: true, allowShellEpoch: 123 });
    expect(values).toMatchObject({ enablePi: enabled, allowShell: true, allowShellEpoch: 123 });
    expect(values).not.toHaveProperty("enableOmp");
    expect(herdrSettings.schema.parse(values)).toEqual(values);
  });

  it("registers Pi, Claude Code, Codex, Antigravity and Generic with the Pi picker icon and no retired provider", () => {
    const registerProvider = vi.fn();
    const stop = contribute({
      registerProvider,
      registerSettings: () => ({ subscribe: () => () => {} }),
      handle: vi.fn(),
      on: vi.fn(),
    } as unknown as PluginServerContext);
    try {
      expect(registerProvider.mock.calls.map(([provider]) => provider.id)).toEqual([
        "herdr-pi",
        "herdr-claude",
        "herdr-codex",
        "herdr-agy",
        "herdr-generic",
      ]);
      expect(registerProvider.mock.calls[0][0]).toMatchObject({ label: "Pi (Mux)", icon: "assets/pi-herdr.svg" });
      expect(getHarness("omp")).toBeUndefined();
    } finally {
      stop();
    }
  });
});
