import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const ROOT_LICENSE_URL = new URL("../../LICENSE", import.meta.url);
const PLUGIN_LICENSE_URL = new URL("../LICENSE", import.meta.url);
const PLUGIN_PACKAGE_JSON_URL = new URL("../package.json", import.meta.url);

describe("LICENSE alignment", () => {
  it("keeps plugin/LICENSE byte-for-byte identical to root LICENSE", async () => {
    const [rootLicense, pluginLicense] = await Promise.all([
      readFile(ROOT_LICENSE_URL, "utf8"),
      readFile(PLUGIN_LICENSE_URL, "utf8"),
    ]);

    expect(pluginLicense).toBe(rootLicense);
  });

  it("retains the MIT License header and both copyright notices", async () => {
    const pluginLicense = await readFile(PLUGIN_LICENSE_URL, "utf8");
    const lines = pluginLicense.split(/\r?\n/);

    expect(lines[0]).toBe("MIT License");
    expect(lines).toContain("Copyright (c) 2026 Dananjay");
    expect(lines).toContain("Copyright (c) 2026 evilgaoshu");
  });

  it("declares MIT license in plugin/package.json", async () => {
    const pkg = JSON.parse(await readFile(PLUGIN_PACKAGE_JSON_URL, "utf8")) as {
      license?: string;
    };

    expect(pkg.license).toBe("MIT");
  });
});
