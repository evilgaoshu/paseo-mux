import { describe, expect, it, vi } from "vitest";
import { checkBackendStatus } from "../server/backend/status.js";
import type { IntegrationInfo } from "../server/backend/protocol.js";

const client = (integrations: IntegrationInfo[] | Error, backend = "tmux") => ({
  ping: vi.fn(async () => ({ type: "pong" as const, version: "3.4.0", protocol: 1, capabilities: { backend } })),
  integrationList: vi.fn(async () => {
    if (integrations instanceof Error) throw integrations;
    return { type: "integration_list" as const, integrations };
  }),
});
const hook = (state: IntegrationInfo["state"]): IntegrationInfo => ({ target: "pi", label: "pi", command: "pi", available: true, state });

describe("checkBackendStatus", () => {
  it("is available with no diagnostic when the session hook is current", async () => {
    await expect(checkBackendStatus(client([hook("current")]), "pi")).resolves.toEqual({ available: true });
  });

  it("stays available and explains an outdated or missing hook", async () => {
    expect(await checkBackendStatus(client([hook("outdated")], "rex"), "pi")).toEqual({
      available: true,
      diagnostic:
        'Optional rex session hook for "pi" is outdated; update from Mux → Hooks or Settings → Plugins → Mux → Session hooks',
    });
    const missing = await checkBackendStatus(client([]), "pi");
    expect(missing.available).toBe(true);
    expect(missing.diagnostic).toBe(
      'Optional tmux session hook for "pi" is not installed (install from Mux → Hooks or Settings → Plugins → Mux → Session hooks for full JSONL transcript binding)',
    );
  });

  it("stays available when the hook check itself fails", async () => {
    const result = await checkBackendStatus(client(new Error("boom")), "pi");
    expect(result).toEqual({ available: true, diagnostic: "Optional tmux session hook check failed: Error: boom" });
  });

  it("stays available and reports could not be checked when the hook state is unknown", async () => {
    const result = await checkBackendStatus(client([hook("unknown")], "herdr-core"), "pi");
    expect(result).toEqual({
      available: true,
      diagnostic: 'Optional herdr-core session hook for "pi" could not be checked',
    });
    expect(result.diagnostic).not.toContain("not installed");
  });

  it("skips the hook check for an adapter that has none", async () => {
    const probe = client([]);
    await expect(checkBackendStatus(probe, null)).resolves.toEqual({ available: true });
    expect(probe.integrationList).not.toHaveBeenCalled();
  });

  it("is unavailable when no backend answers ping", async () => {
    const result = await checkBackendStatus(
      { ping: async () => { throw new Error("connect ENOENT"); }, integrationList: async () => ({ type: "integration_list", integrations: [] }) },
      "pi",
    );
    expect(result.available).toBe(false);
    expect(result.diagnostic).toContain("No terminal backend is reachable");
  });
});
