import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { muxQuotaRefreshRpc } from "../shared/rpc.js";

// The screens pull in react-native, which can't load under Node; only the contribution ids matter here.
vi.mock("../client/overview", () => ({ MuxOverviewScreen: () => null }));
vi.mock("../client/settings", () => ({ MuxSettings: () => null }));
vi.mock("../client/sidebar", () => ({ MuxSidebarItem: () => null }));
vi.mock("../client/chat-viewer", () => ({ MuxChatViewer: () => null }));
vi.mock("../client/pending-steers-pill", () => ({ MuxPendingSteersPill: () => null }));
vi.mock("../client/decision-row", () => ({ DecisionRow: () => null }));
vi.mock("../client/activity-group-row", () => ({ ActivityGroupRow: () => null }));
vi.mock("../client/home", () => ({
  MuxHomePill: () => null,
  MuxModelPill: () => null,
  MuxReconnectPill: () => null,
}));

// Paseo's client loader (packages/app/src/plugins/evaluate.ts) rejects any id or renderer kind outside this pattern,
// and a rejection fails the whole plugin ("Invalid timeline renderer kind: mux.decision").
const PASEO_ID = /^[a-z][a-z0-9-]*$/;

describe("client contributions", () => {
  it("uses only ids and timeline renderer kinds that Paseo's loader accepts, and wires the quota refresh command", async () => {
    const ids: string[] = [];
    const pillItems: Array<{ id?: string; title?: string; Component?: unknown }> = [];
    const commands: Array<{ id?: string; onSelect?: (ctx: { rpc: (contract: unknown, input: unknown) => Promise<unknown> }) => Promise<void> | void }> = [];
    const slashCommands: Array<{ name?: string; context?: string; onSubmit?: (ctx: { rpc: (contract: unknown, input: unknown) => Promise<unknown>; args: string }) => Promise<void> | void }> = [];
    const client = new Proxy({}, {
      get: (_target, method: string) => (contribution: { id?: string; kind?: string; name?: string; title?: string; context?: string; Component?: unknown; onSelect?: (ctx: never) => Promise<void> | void; onSubmit?: (ctx: never) => Promise<void> | void }) => {
        ids.push(
          method === "addTimelineRenderer"
            ? contribution.kind ?? ""
            : method === "addSlashCommand"
              ? contribution.name ?? ""
              : contribution.id ?? "",
        );
        if (method === "addCommandCenterItem") commands.push(contribution as (typeof commands)[number]);
        if (method === "addSlashCommand") slashCommands.push(contribution as (typeof slashCommands)[number]);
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
    expect(pillItems).toEqual([
      { id: "mux-home", title: "Mux", Component: expect.any(Function) },
      { id: "mux-model", title: "Model", Component: expect.any(Function) },
      { id: "mux-reconnect", title: "Reconnect", Component: expect.any(Function) },
      { id: "mux-chat-viewer", title: "Mux", Component: expect.any(Function) },
      { id: "mux-pending-steers", title: "Queued", Component: expect.any(Function) },
    ]);

    const quotaCommand = commands.find((cmd) => cmd.id === "mux-refresh-agy-quota");
    expect(quotaCommand).toBeDefined();
    const rpc = vi.fn(async () => ({}));
    await quotaCommand!.onSelect!({ rpc });
    expect(rpc).toHaveBeenCalledExactlyOnceWith(muxQuotaRefreshRpc, { adapterId: "agy" });

    const slashQuota = slashCommands.find((cmd) => cmd.name === "refresh-quota");
    expect(slashQuota).toMatchObject({ name: "refresh-quota", context: "agent" });
    const slashRpc = vi.fn(async () => ({}));
    await slashQuota!.onSubmit!({ rpc: slashRpc, args: "" });
    expect(slashRpc).toHaveBeenCalledExactlyOnceWith(muxQuotaRefreshRpc, { adapterId: "agy" });
    cleanup();
  });

  it("skips addComposerPillItem, addSlashCommand, and workspaceLayout cleanly on older Paseo hosts", async () => {
    const methods: string[] = [];
    const client = new Proxy({}, {
      get: (_target, method: string) => {
        if (method === "addComposerPillItem" || method === "addSlashCommand" || method === "workspaceLayout") return undefined;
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
    expect(methods).not.toContain("addSlashCommand");
    expect(methods).not.toContain("workspaceLayout");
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

  it("exports every Paseo-registered client component as a plain function, not React.memo", async () => {
    // Paseo's client loader checks `typeof Component === "function"` and rejects React.memo exotic objects.
    const root = fileURLToPath(new URL("..", import.meta.url));
    const entrySource = await readFile(join(root, "index.client.tsx"), "utf8");
    const registered = new Set<string>();
    for (const match of entrySource.matchAll(/Component:\s*([A-Za-z_$][A-Za-z0-9_$]*)/g)) {
      registered.add(match[1]);
    }
    expect(registered.size).toBeGreaterThan(0);

    const importMap = new Map<string, string>();
    for (const match of entrySource.matchAll(/import\s*\{([^}]+)\}\s*from\s*"(\.\/client\/[^"]+)"/g)) {
      const modulePath = `${match[2].replace(/^\.\//, "")}.tsx`;
      for (const spec of match[1].split(",")) {
        const name = spec.trim().split(/\s+as\s+/).pop()?.trim();
        if (name) importMap.set(name, modulePath);
      }
    }

    const offenders: string[] = [];
    for (const name of registered) {
      const relPath = importMap.get(name);
      expect(relPath, `expected ${name} to be imported from ./client/*`).toBeDefined();
      const source = await readFile(join(root, relPath!), "utf8");
      const memoExport = new RegExp(`export\\s+(?:const|let|var)\\s+${name}\\s*=\\s*(?:React\\.)?memo\\s*\\(`);
      if (memoExport.test(source)) offenders.push(`${relPath}:${name}`);
    }
    expect(offenders).toEqual([]);
  });
});
