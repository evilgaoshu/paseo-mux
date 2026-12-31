import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { registerToastApi, resetToastBridge } from "../client/toast-bridge.js";
import { muxQuotaRefreshRpc } from "../shared/rpc.js";

// The screens pull in react-native, which can't load under Node; only the contribution ids matter here.
vi.mock("../client/overview", () => ({ MuxOverviewScreen: () => null }));
vi.mock("../client/settings", () => ({ MuxSettings: () => null }));
vi.mock("../client/sidebar", () => ({
  MuxSidebarItem: () => null,
  MuxWorkspaceRowBadge: () => null,
}));
vi.mock("../client/chat-viewer", () => ({ MuxChatViewer: () => null }));
vi.mock("../client/pending-steers-pill", () => ({ MuxPendingSteersPill: () => null }));
vi.mock("../client/goal-pill", () => ({ MuxGoalPill: () => null }));
vi.mock("../client/decision-row", () => ({ DecisionRow: () => null }));
vi.mock("../client/activity-group-row", () => ({ ActivityGroupRow: () => null }));
vi.mock("../client/home", () => ({
  MuxHomePill: () => null,
  MuxTerminalPill: () => null,
  MuxReconnectPill: () => null,
}));
vi.mock("../client/current-chat-pill", () => ({ MuxCurrentChatPill: () => null }));
vi.mock("../client/backend-label", () => ({ MuxBackendLabel: () => null }));
vi.mock("../client/close-panel-pill", () => ({
  MuxClosePanelPill: () => null,
}));

// Paseo's client loader (packages/app/src/plugins/evaluate.ts) rejects any id or renderer kind outside this pattern,
// and a rejection fails the whole plugin ("Invalid timeline renderer kind: mux.decision").
const PASEO_ID = /^[a-z][a-z0-9-]*$/;

describe("client contributions", () => {
  it("uses only ids and timeline renderer kinds that Paseo's loader accepts, and wires actions, keybindings, badges, notifications, and quota refresh", async () => {
    const ids: string[] = [];
    const callOrder: string[] = [];
    const actions: Array<{ id?: string; title?: string; context?: string; run?: (ctx: { rpc: (contract: unknown, input: unknown) => Promise<unknown> }) => Promise<void> | void }> = [];
    const keybindings: Array<{ action?: string; combo?: string; id?: string; when?: { scope?: string } }> = [];
    const composerItems: Array<{ id?: string; Component?: unknown }> = [];
    const pillItems: Array<{ id?: string; title?: string; Component?: unknown }> = [];
    const workspaceBadges: Array<{ id?: string; title?: string; icon?: string; Component?: unknown }> = [];
    const notificationHandlers: unknown[] = [];
    const commands: Array<{ id?: string; action?: string; keywords?: readonly string[]; onSelect?: (ctx: { rpc: (contract: unknown, input: unknown) => Promise<unknown> }) => Promise<void> | void }> = [];
    const slashCommands: Array<{ name?: string; context?: string; onSubmit?: (ctx: { rpc: (contract: unknown, input: unknown) => Promise<unknown>; args: string }) => Promise<void> | void }> = [];
    const client = new Proxy({}, {
      get: (_target, method: string) => (contribution: unknown) => {
        callOrder.push(method);
        if (method === "onNotificationOpen") {
          notificationHandlers.push(contribution);
          return () => {};
        }
        const entry = contribution as {
          id?: string;
          kind?: string;
          name?: string;
          action?: string;
          title?: string;
          icon?: string;
          context?: string;
          combo?: string;
          when?: { scope?: string };
          Component?: unknown;
          run?: (ctx: never) => Promise<void> | void;
          onSelect?: (ctx: never) => Promise<void> | void;
          onSubmit?: (ctx: never) => Promise<void> | void;
        };
        if (method === "addKeybinding") {
          ids.push(entry.id ?? entry.action ?? "");
          keybindings.push(entry);
          return () => {};
        }
        if (method !== "workspaceLayout" && method !== "rpc" && method !== "subscribe") {
          ids.push(
            method === "addTimelineRenderer"
              ? entry.kind ?? ""
              : method === "addSlashCommand"
                ? entry.name ?? ""
                : entry.id ?? "",
          );
        }
        if (method === "addAction") actions.push(entry as (typeof actions)[number]);
        if (method === "addCommandCenterItem") commands.push(entry as (typeof commands)[number]);
        if (method === "addSlashCommand") slashCommands.push(entry as (typeof slashCommands)[number]);
        if (method === "addComposerItem") composerItems.push(entry);
        if (method === "addComposerPillItem") pillItems.push(entry);
        if (method === "addWorkspaceRowBadgeItem") workspaceBadges.push(entry);
        return () => {};
      },
    });
    // A computed specifier: the server tsconfig that checks tests has no JSX; Vitest resolves the .tsx at run time.
    const entry = "../index.client.js";
    const { default: contribute } = await import(entry) as { default: (client: never) => () => void };
    const cleanup = contribute(client as never);
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.filter((id) => !PASEO_ID.test(id))).toEqual([]);

    // Actions must be registered before keybindings and action-backed Command Center items.
    const lastActionIdx = callOrder.lastIndexOf("addAction");
    const firstKeybindingIdx = callOrder.indexOf("addKeybinding");
    const firstCommandIdx = callOrder.indexOf("addCommandCenterItem");
    expect(lastActionIdx).toBeGreaterThanOrEqual(0);
    expect(firstKeybindingIdx).toBeGreaterThan(lastActionIdx);
    expect(firstCommandIdx).toBeGreaterThan(lastActionIdx);

    expect(actions.map((a) => a.id)).toEqual([
      "open-mux",
      "jump-next-blocked",
      "refresh-overview",
      "refresh-quota",
    ]);
    expect(keybindings).toEqual([
      { action: "open-mux", combo: "Mod+Shift+M" },
      { action: "jump-next-blocked", combo: "Mod+Shift+J" },
      { action: "refresh-overview", combo: "R", when: { scope: "mux-overview" } },
    ]);
    expect(commands.filter((c) => c.action).map((c) => ({ id: c.id, action: c.action }))).toEqual([
      { id: "open-mux", action: "open-mux" },
      { id: "mux-next-blocked", action: "jump-next-blocked" },
      { id: "mux-refresh", action: "refresh-overview" },
      { id: "mux-refresh-agy-quota", action: "refresh-quota" },
    ]);
    expect(commands.find((c) => c.id === "mux-settings")).toBeDefined();

    expect(workspaceBadges).toEqual([
      { id: "mux-attention", title: "Mux agents", icon: "SquareTerminal", Component: expect.any(Function) },
    ]);
    expect(notificationHandlers).toHaveLength(1);
    expect(typeof notificationHandlers[0]).toBe("function");

    expect(composerItems).toEqual([{ id: "mux-backend", Component: expect.any(Function) }]);
    expect(pillItems).toEqual([
      { id: "mux-home", title: "Mux", Component: expect.any(Function) },
      { id: "mux-terminal", title: "Terminal", Component: expect.any(Function) },
      { id: "mux-reconnect", title: "Reconnect", Component: expect.any(Function) },
      { id: "mux-current-chat", title: "Open current chat", Component: expect.any(Function) },
      { id: "mux-close-panel", title: "Close panel", Component: expect.any(Function) },
      { id: "mux-goal", title: "Goal", Component: expect.any(Function) },
      { id: "mux-pending-steers", title: "Queued", Component: expect.any(Function) },
      { id: "mux-chat-viewer", title: "Mux", Component: expect.any(Function) },
    ]);

    const quotaAction = actions.find((a) => a.id === "refresh-quota");
    expect(quotaAction).toBeDefined();
    const toast = { show: vi.fn(), error: vi.fn() };
    resetToastBridge();
    const unregisterToast = registerToastApi(toast);
    try {
      const rpc = vi.fn(async () => ({}));
      await quotaAction!.run!({ rpc });
      expect(rpc).toHaveBeenCalledExactlyOnceWith(muxQuotaRefreshRpc, { adapterId: "agy" });
      expect(toast.show).toHaveBeenCalledExactlyOnceWith("Antigravity quota refreshed", { variant: "success" });

      const slashQuota = slashCommands.find((cmd) => cmd.name === "refresh-quota");
      expect(slashQuota).toMatchObject({ name: "refresh-quota", context: "agent" });
      const slashRpc = vi.fn(async () => ({}));
      await slashQuota!.onSubmit!({ rpc: slashRpc, args: "" });
      expect(slashRpc).toHaveBeenCalledExactlyOnceWith(muxQuotaRefreshRpc, { adapterId: "agy" });
      expect(toast.show).toHaveBeenCalledTimes(2);

      // Slash command error path cleans RPC protocol metadata via shared runQuotaRefresh helper.
      const failingSlashRpc = vi.fn(async () => {
        throw new Error("CLI unavailable requestType=plugin.rpc.invoke.request code=handler_error");
      });
      await slashQuota!.onSubmit!({ rpc: failingSlashRpc, args: "" });
      expect(failingSlashRpc).toHaveBeenCalledTimes(1);
      expect(toast.error).toHaveBeenCalledExactlyOnceWith("CLI unavailable");
    } finally {
      unregisterToast();
      cleanup();
    }
  });

  it("degrades cleanly on older Paseo 0.19.x hosts without newer contribution APIs", async () => {
    const methods: string[] = [];
    const commands: Array<{ id?: string; onSelect?: (ctx: { rpc: (contract: unknown, input: unknown) => Promise<unknown> }) => Promise<void> | void }> = [];
    const omitted = new Set([
      "addComposerPillItem",
      "addSlashCommand",
      "workspaceLayout",
      "addAction",
      "addKeybinding",
      "addWorkspaceRowBadgeItem",
      "onNotificationOpen",
      "subscribe",
    ]);
    const client = new Proxy({}, {
      get: (_target, method: string) => {
        if (omitted.has(method)) return undefined;
        return (contribution: unknown) => {
          methods.push(method);
          if (method === "addCommandCenterItem") {
            commands.push(contribution as (typeof commands)[number]);
          }
          return () => {};
        };
      },
    });
    const entry = "../index.client.js";
    const { default: contribute } = await import(entry) as { default: (client: never) => () => void };
    const cleanup = contribute(client as never);
    for (const absent of omitted) {
      expect(methods).not.toContain(absent);
    }
    const quotaCommand = commands.find((cmd) => cmd.id === "mux-refresh-agy-quota");
    expect(quotaCommand?.onSelect).toBeTypeOf("function");
    const rpc = vi.fn(async () => ({}));
    await quotaCommand!.onSelect!({ rpc });
    expect(rpc).toHaveBeenCalledExactlyOnceWith(muxQuotaRefreshRpc, { adapterId: "agy" });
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
