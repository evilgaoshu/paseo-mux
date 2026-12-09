import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

// The screens pull in react-native, which can't load under Node; only the contribution ids matter here.
vi.mock("../client/overview", () => ({ MuxOverviewScreen: () => null }));
vi.mock("../client/settings", () => ({ MuxSettings: () => null }));
vi.mock("../client/sidebar", () => ({ MuxSidebarItem: () => null }));
vi.mock("../client/chat-viewer", () => ({ MuxChatViewer: () => null }));
vi.mock("../client/decision-row", () => ({ DecisionRow: () => null }));
vi.mock("../client/home", () => ({ registerMuxHome: () => () => {} }));

// Paseo's client loader (packages/app/src/plugins/evaluate.ts) rejects any id or renderer kind outside this pattern,
// and a rejection fails the whole plugin ("Invalid timeline renderer kind: mux.decision").
const PASEO_ID = /^[a-z][a-z0-9-]*$/;

describe("client contributions", () => {
  it("uses only ids and timeline renderer kinds that Paseo's loader accepts, and wires the quota refresh command", async () => {
    const ids: string[] = [];
    const pillItems: Array<{ id?: string; title?: string; Component?: unknown }> = [];
    const commands: Array<{ id?: string; onSelect?: (ctx: { openScreen: (input: { screenId: string; params?: Record<string, string> }) => void }) => Promise<void> | void }> = [];
    const client = new Proxy({}, {
      get: (_target, method: string) => (contribution: { id?: string; kind?: string; title?: string; Component?: unknown; onSelect?: (ctx: never) => Promise<void> | void }) => {
        ids.push(method === "addTimelineRenderer" ? contribution.kind ?? "" : contribution.id ?? "");
        if (method === "addCommandCenterItem") commands.push(contribution as (typeof commands)[number]);
        if (method === "addComposerPillItem") pillItems.push(contribution);
        return () => {};
      },
    });
    // A computed specifier: the server tsconfig that checks tests has no JSX; Vitest resolves the .tsx at run time.
    const entry = "../index.client.js";
    const { default: contribute } = await import(entry) as { default: (client: never) => () => void };
    const cleanup = contribute(client as never);
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.filter((id) => !PASEO_ID.test(id))).toEqual([]);
    expect(pillItems).toEqual([{ id: "mux-chat-viewer", title: "Mux", Component: expect.any(Function) }]);

    const quotaCommand = commands.find((cmd) => cmd.id === "mux-refresh-agy-quota");
    expect(quotaCommand).toBeDefined();
    const openScreen = vi.fn();
    await quotaCommand!.onSelect!({ openScreen });
    expect(openScreen).toHaveBeenCalledExactlyOnceWith({
      screenId: "mux-overview",
      params: { sheet: "backends", refreshQuota: expect.any(String) },
    });
    cleanup();
  });

  it("skips addComposerPillItem cleanly on older Paseo hosts (< 0.20)", async () => {
    const methods: string[] = [];
    const client = new Proxy({}, {
      get: (_target, method: string) => {
        if (method === "addComposerPillItem") return undefined;
        return () => {
          methods.push(method);
          return () => {};
        };
      },
    });
    const entry = "../index.client.js";
    const { default: contribute } = await import(entry) as { default: (client: never) => () => void };
    const cleanup = contribute(client as never);
    expect(methods).not.toContain("addComposerPillItem");
    expect(() => cleanup()).not.toThrow();
  });

  it("refreshes quota through mux.quota.refresh, never the legacy single-harness alias", async () => {
    // The alias stays registered on the server for one version; the client must not depend on it.
    const root = fileURLToPath(new URL("..", import.meta.url));
    const clientFiles = (await readdir(join(root, "client"), { recursive: true }))
      .filter((file) => /\.tsx?$/.test(file))
      .map((file) => join("client", file));
    const offenders: string[] = [];
    for (const file of [...clientFiles, "index.client.tsx"]) {
      const source = await readFile(join(root, file), "utf8");
      if (/muxQuotaRefreshAgyRpc|legacyQuotaRefreshRpcs|mux\.quota\.refresh-agy/.test(source)) offenders.push(file);
    }
    expect(clientFiles.length).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });
});
