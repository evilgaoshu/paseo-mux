import { readFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { describe, expect, it, vi } from "vitest";
import { ModelCache } from "../server/config.js";
import { genericAdapter } from "../server/harness/generic/adapter.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { harnesses } from "../server/harness/registry.js";
import { createMuxProvider } from "../server/provider.js";
import { NATIVE_DEFAULT_MODEL } from "../shared/model.js";

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ASSETS_DIR = resolve(PLUGIN_ROOT, "assets");

async function readProviderCatalog(adapter: Parameters<typeof createMuxProvider>[0]) {
  const provider = createMuxProvider(adapter, async () => "/tmp/unused.sock");
  const connection = await provider.connect({
    versions: [1],
    capabilities: ["session.list", "session.persistence", "prompt.message"],
  });
  try {
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({ type: "catalog", requestId: "cat-1" });
    await vi.waitFor(() => {
      expect(events.some((event) => event.type === "catalog" && event.requestId === "cat-1")).toBe(true);
    });
    const event = events.find((candidate) => candidate.type === "catalog" && candidate.requestId === "cat-1");
    if (event?.type !== "catalog") throw new Error("Missing catalog response");
    return event.catalog;
  } finally {
    await connection.close();
  }
}

describe("mux provider registration metadata", () => {
  it("declares a valid self-contained currentColor SVG icon under plugin/assets/ for every registered adapter and forwards it", async () => {
    expect(harnesses.length).toBeGreaterThan(0);

    for (const adapter of harnesses) {
      expect(adapter.icon, `adapter "${adapter.id}" must declare an icon`).toMatch(/^assets\/[a-z0-9-]+\.svg$/);
      const iconPath = resolve(PLUGIN_ROOT, adapter.icon!);
      expect(relative(ASSETS_DIR, iconPath).startsWith("..")).toBe(false);

      const raw = await readFile(iconPath, "utf8");
      const trimmed = raw.trim();
      expect(trimmed.startsWith("<svg")).toBe(true);
      expect(trimmed.endsWith("</svg>")).toBe(true);
      expect(trimmed).toContain('xmlns="http://www.w3.org/2000/svg"');
      expect(trimmed).toContain('viewBox="0 0 24 24"');
      expect(trimmed).toContain("currentColor");

      // Self-contained: no scripts, external references, or hardcoded colors.
      const withoutXmlns = trimmed.replaceAll('xmlns="http://www.w3.org/2000/svg"', "");
      expect(withoutXmlns).not.toMatch(/https?:\/\//i);
      expect(withoutXmlns).not.toMatch(/<(?:script|image|use)\b/i);
      expect(withoutXmlns).not.toMatch(/\b(?:xlink:)?href\s*=/i);
      expect(withoutXmlns).not.toMatch(/#[0-9a-f]{3,8}\b/i);
      expect(withoutXmlns).not.toMatch(/\b(?:rgb|hsl)a?\s*\(/i);

      const provider = createMuxProvider(adapter, async () => "/tmp/unused.sock");
      expect(provider.icon).toBe(adapter.icon);
    }
  });

  it("sets accurate labels and descriptions for launchable and attach-only adapters", () => {
    const launchableIds = new Set(["pi", "claude", "codex", "agy"]);

    for (const adapter of harnesses) {
      const provider = createMuxProvider(adapter, async () => "/tmp/unused.sock");
      expect(provider.id).toBe(`mux-${adapter.id}`);

      if (launchableIds.has(adapter.id)) {
        expect(adapter.launch).toBeDefined();
        expect(adapter.experimental).toBeUndefined();
        expect(provider.label).toBe(`${adapter.label} (Mux)`);
        expect(provider.description).toBe(
          `Run or attach ${adapter.label} in a live terminal pane (herdr-core, Rex (Experimental), or tmux)`,
        );
      } else {
        expect(adapter.id).toBe("generic");
        expect(adapter.launch).toBeUndefined();
        expect(adapter.experimental).toBe(true);
        expect(provider.label).toBe("Generic (Mux · Experimental)");
        expect(provider.description).toBe(
          "Experimental — attach an existing terminal agent pane in herdr-core, Rex (Experimental), or tmux",
        );
      }
    }
  });

  it("uses attach-only fallback model label for Generic (Mux) while preserving Configured default for launchable adapters", async () => {
    expect(new ModelCache().catalog()).toEqual({
      models: [{ id: NATIVE_DEFAULT_MODEL, label: "Configured default", isDefault: true }],
      modes: [],
    });
    expect(new ModelCache({ canLaunch: true }).catalog()).toEqual({
      models: [{ id: NATIVE_DEFAULT_MODEL, label: "Configured default", isDefault: true }],
      modes: [],
    });
    expect(new ModelCache({ canLaunch: false }).catalog()).toEqual({
      models: [{ id: NATIVE_DEFAULT_MODEL, label: "Attach existing terminal pane only", isDefault: true }],
      modes: [],
    });

    const genericCatalog = await readProviderCatalog(genericAdapter);
    expect(genericCatalog).toEqual({
      models: [{ id: NATIVE_DEFAULT_MODEL, label: "Attach existing terminal pane only", isDefault: true }],
      modes: [],
    });

    const piCatalog = await readProviderCatalog(piAdapter);
    expect(piCatalog).toEqual({
      models: [{ id: NATIVE_DEFAULT_MODEL, label: "Configured default", isDefault: true }],
      modes: [],
    });

    for (const adapter of harnesses) {
      if (!adapter.launch) continue;
      // Strip readCatalog so the empty-cache fallback is deterministic regardless of local CLI config.
      const catalog = await readProviderCatalog({ ...adapter, readCatalog: undefined });
      expect(catalog).toEqual({
        models: [{ id: NATIVE_DEFAULT_MODEL, label: "Configured default", isDefault: true }],
        modes: [],
      });
    }
  });
});
