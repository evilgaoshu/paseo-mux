import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkPaseoUsageGuard, PASEO_USAGE_GUARD_WARNING } from "../server/paseo-usage-guard.js";
import { usageGuardBanner } from "../client/helpers.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "paseo-guard-test-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe("checkPaseoUsageGuard", () => {
  it("reports safe=true when daemon.usage.enabled is explicitly false", async () => {
    const paseoHome = join(dir, ".paseo");
    await mkdir(paseoHome, { recursive: true });
    const configPath = join(paseoHome, "config.json");
    await writeFile(configPath, JSON.stringify({ daemon: { usage: { enabled: false }, secret: "do-not-leak" } }));
    const result = await checkPaseoUsageGuard({ home: dir, env: {} });
    expect(result).toEqual({ configPath, usageEnabled: false, safe: true, warning: null });
    expect(JSON.stringify(result)).not.toContain("do-not-leak");
    expect(usageGuardBanner(result)).toBeNull();
  });

  it("reports safe=false with usageEnabled=true when daemon.usage.enabled is true", async () => {
    const customHome = join(dir, "custom-paseo");
    await mkdir(customHome, { recursive: true });
    const configPath = join(customHome, "config.json");
    await writeFile(configPath, JSON.stringify({ daemon: { usage: { enabled: true } } }));
    const result = await checkPaseoUsageGuard({ home: dir, env: { PASEO_HOME: customHome } });
    expect(result).toEqual({ configPath, usageEnabled: true, safe: false, warning: PASEO_USAGE_GUARD_WARNING });
    expect(usageGuardBanner(result)).toContain(configPath);
    expect(usageGuardBanner(result)).toContain('"enabled": false');
  });

  it("reports safe=false with usageEnabled='default' when config.json is missing, malformed, or omits the flag", async () => {
    const missing = await checkPaseoUsageGuard({ home: dir, env: {} });
    expect(missing.usageEnabled).toBe("default");
    expect(missing.safe).toBe(false);
    expect(missing.warning).toBe(PASEO_USAGE_GUARD_WARNING);

    const paseoHome = join(dir, ".paseo");
    await mkdir(paseoHome, { recursive: true });
    await writeFile(join(paseoHome, "config.json"), "{not-valid-json");
    const malformed = await checkPaseoUsageGuard({ home: dir, env: {} });
    expect(malformed.usageEnabled).toBe("default");
    expect(malformed.safe).toBe(false);

    await writeFile(join(paseoHome, "config.json"), JSON.stringify({ daemon: {} }));
    const omitted = await checkPaseoUsageGuard({ home: dir, env: {} });
    expect(omitted.usageEnabled).toBe("default");
    expect(omitted.safe).toBe(false);
  });
});
