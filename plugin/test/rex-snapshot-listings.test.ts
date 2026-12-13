import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import {
  AgentListResultSchema,
  PaneListResultSchema,
  TabListResultSchema,
  WorkspaceListResultSchema,
  type PaneProcessInfo,
} from "../server/backend/protocol.js";
import { listPaneTargets } from "../server/backend/targets.js";
import { bindingOf } from "../server/binding.js";
import { FinishedUnseenStore } from "../server/finished-unseen.js";
import { harnesses } from "../server/harness/registry.js";
import { createRexClient } from "../server/rex/client.js";
import { parseWindowsAndEmbeddedBlocks } from "../server/rex/snapshot-listings.js";
import { registerManagementRpcs } from "../server/rpc.js";
import { MuxHarnessSession } from "../server/session.js";
import { muxOverviewRpc } from "../shared/rpc.js";
import type { BackendSubscription, SubscriptionEventEnvelope } from "../server/backend/types.js";
import { makeFakeAdapter } from "./fake-harness.js";

const sessionConfig: ProviderSessionConfig = {
  cwd: "/repo",
  env: { PASEO_AGENT_ID: "agent-rex-320" },
  mcpServers: {},
  settings: {},
  persist: true,
};

function idleSubscription(): BackendSubscription {
  let resolveNext: ((res: IteratorResult<SubscriptionEventEnvelope>) => void) | null = null;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    resolveNext?.({ value: undefined, done: true });
    resolveNext = null;
  };
  const iter: AsyncIterator<SubscriptionEventEnvelope> = {
    next: () => {
      if (closed) return Promise.resolve({ value: undefined, done: true });
      return new Promise((resolve) => {
        resolveNext = resolve;
      });
    },
    return: () => {
      close();
      return Promise.resolve({ value: undefined, done: true });
    },
  };
  return { [Symbol.asyncIterator]: () => iter, close };
}

let dir: string;
const cleanups: Array<() => void> = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "rex-snapshot-listings-test-"));
});

afterEach(async () => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
  await rm(dir, { recursive: true, force: true });
});

describe("parseWindowsAndEmbeddedBlocks ID normalization (#320)", () => {
  it("normalizes unprefixed active_window_id and focused_block_id against prefixed and unprefixed window/block IDs", () => {
    const stdout = JSON.stringify({
      active_window_id: "w-2",
      windows: [
        {
          window_id: "window:w-1",
          label: "Inactive",
          focused_block_id: "b-1",
          layers: [
            {
              blocks: [
                { block_id: "block:b-1", label: "shell-1", creator_name: "com.superlogical.terminal" },
              ],
            },
          ],
        },
        {
          window_id: "w-2",
          label: "Active",
          focused_block_id: "b-2",
          layers: [
            {
              blocks: [
                { block_id: "b-2", label: "claude", creator_name: "com.superlogical.terminal" },
                { block_id: "block:b-3", label: "shell-2", creator_name: "com.superlogical.terminal" },
              ],
            },
          ],
        },
      ],
    });

    const parsed = parseWindowsAndEmbeddedBlocks(null, "session:s-1", stdout);
    expect(parsed.hasEmbeddedLayers).toBe(true);
    expect(parsed.windows).toMatchObject([
      { id: "window:w-1", active: false },
      { id: "window:w-2", active: true },
    ]);
    expect([...parsed.focusedBlockIds]).toEqual(["block:b-2"]);
    expect(parsed.blocks).toMatchObject([
      { id: "block:b-1", windowId: "window:w-1", focused: false },
      { id: "block:b-2", windowId: "window:w-2", focused: true },
      { id: "block:b-3", windowId: "window:w-2", focused: false },
    ]);
  });

  it("propagates normalized active/focused flags through RexClient tab.list, pane.list, and workspace.list on fallback block ls", async () => {
    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "hooks"),
      env: {},
      includeRemoteHosts: false,
      localCacheTtlMs: 0,
      readProcArgv: async () => null,
      execRex: async (args) => {
        const rest = args[0] === "--autostart=false" ? args.slice(1) : args;
        if (rest[0] === "ls") {
          return { stdout: JSON.stringify({ sessions: [{ session_id: "s-1", label: "Work" }] }), stderr: "" };
        }
        if (rest[0] === "window" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              active_window_id: "w-1",
              windows: [
                { window_id: "window:w-1", label: "Main", focused_block_id: "b-1" },
                { window_id: "window:w-2", label: "Other", focused_block_id: "b-2" },
              ],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              blocks: [
                { block_id: "block:b-1", window_id: "window:w-1", creator_name: "com.superlogical.terminal", label: "p1" },
                { block_id: "b-2", window_id: "w-2", creator_name: "com.superlogical.terminal", label: "p2" },
              ],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest[rest.indexOf("-b") + 2];
          if (method === "process") {
            return { stdout: JSON.stringify({ child: { pid: 100, name: "zsh" }, foreground: { pid: 100, name: "zsh" } }), stderr: "" };
          }
          if (method === "pwd") return { stdout: JSON.stringify("file://host/repo"), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify({ title: "zsh" }), stderr: "" };
          return { stdout: JSON.stringify({ records: [] }), stderr: "" };
        }
        return { stdout: "{}", stderr: "" };
      },
    });
    cleanups.push(() => client.dispose());

    const tabs = TabListResultSchema.parse(await client.request("tab.list", {}));
    expect(tabs.tabs).toMatchObject([
      { tab_id: "rex:window:w-1", focused: true },
      { tab_id: "rex:window:w-2", focused: false },
    ]);

    const panes = PaneListResultSchema.parse(await client.request("pane.list", {}));
    expect(panes.panes).toMatchObject([
      { pane_id: "rex:block:b-1", focused: true },
      { pane_id: "rex:block:b-2", focused: false },
    ]);

    const workspaces = WorkspaceListResultSchema.parse(await client.request("workspace.list", {}));
    expect(workspaces.workspaces).toMatchObject([
      { workspace_id: "rex:session:s-1", focused: true, active_tab_id: "rex:window:w-1" },
    ]);
  });
});

describe("rawListSessionLayoutFor / rawListWindowsFor local error propagation (#320)", () => {
  it("rethrows unexpected local errors from window ls and block ls while preserving unreachable/ENOENT/remote-non-strict empty fallback", async () => {
    let windowError: Error | null = null;
    let blockError: Error | null = null;
    let windowHasLayers = false;

    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "hooks"),
      env: {},
      includeRemoteHosts: false,
      localCacheTtlMs: 0,
      readProcArgv: async () => null,
      execRex: async (args) => {
        const rest = args[0] === "--autostart=false" ? args.slice(1) : args;
        if (rest[0] === "ls") {
          return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "Work" }] }), stderr: "" };
        }
        if (rest[0] === "window" && rest[1] === "ls") {
          if (windowError) throw windowError;
          return {
            stdout: JSON.stringify({
              active_window_id: "window:w-1",
              windows: [
                {
                  window_id: "window:w-1",
                  label: "Main",
                  focused_block_id: "block:b-1",
                  ...(windowHasLayers
                    ? {
                        layers: [
                          {
                            blocks: [
                              { block_id: "block:b-1", label: "shell", creator_name: "com.superlogical.terminal" },
                            ],
                          },
                        ],
                      }
                    : {}),
                },
              ],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "ls") {
          if (blockError) throw blockError;
          return {
            stdout: JSON.stringify({
              blocks: [
                { block_id: "block:b-1", window_id: "window:w-1", creator_name: "com.superlogical.terminal", label: "shell" },
              ],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest[rest.indexOf("-b") + 2];
          if (method === "process") {
            return { stdout: JSON.stringify({ child: { pid: 100, name: "zsh" }, foreground: { pid: 100, name: "zsh" } }), stderr: "" };
          }
          if (method === "pwd") return { stdout: JSON.stringify("file://host/repo"), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify({ title: "zsh" }), stderr: "" };
          return { stdout: JSON.stringify({ records: [] }), stderr: "" };
        }
        return { stdout: "{}", stderr: "" };
      },
    });
    cleanups.push(() => client.dispose());

    // 1. Unexpected local error on `block ls` (after `window ls` without layers) MUST reject.
    blockError = Object.assign(new Error("rex block ls timed out"), { code: "ETIMEDOUT", killed: true });
    await expect(client.request("pane.list", {})).rejects.toThrow(/rex block ls timed out/);
    await expect(client.request("agent.list", {})).rejects.toThrow(/rex block ls timed out/);
    await expect(client.request("agent.list", { terminal_id: "rex:block:b-1" })).rejects.toThrow(/rex block ls timed out/);
    blockError = null;

    // 2. Unexpected local error on `window ls` MUST reject (including tab.close via rawListWindowsFor).
    windowHasLayers = true;
    windowError = Object.assign(new Error("rex window ls EACCES"), { code: "EACCES", stderr: "Permission denied" });
    await expect(client.request("pane.list", {})).rejects.toThrow(/rex window ls EACCES/);
    await expect(client.request("tab.list", {})).rejects.toThrow(/rex window ls EACCES/);
    await expect(client.request("agent.list", { terminal_id: "rex:block:b-1" })).rejects.toThrow(/rex window ls EACCES/);
    await expect(client.request("tab.close", { tab_id: "rex:window:w-1" })).rejects.toThrow(/rex window ls EACCES/);

    // 3. Local server unreachable (exit code 4) preserves empty fallback.
    windowError = Object.assign(new Error("server unreachable"), { code: 4, stderr: "rex server unreachable" });
    const unreachablePanes = PaneListResultSchema.parse(await client.request("pane.list", {}));
    expect(unreachablePanes.panes).toEqual([]);

    // 4. Local ENOENT binary preserves empty fallback.
    windowError = Object.assign(new Error("spawn rex ENOENT"), { code: "ENOENT" });
    const enoentPanes = PaneListResultSchema.parse(await client.request("pane.list", {}));
    expect(enoentPanes.panes).toEqual([]);

    // 5. Remote host: non-strict overview/fresh pane.list preserves empty fallback, while strict targeted agent.list throws.
    const remoteClient = createRexClient({
      home: dir,
      hookStateDir: join(dir, "remote-hooks"),
      env: {},
      includeRemoteHosts: true,
      localCacheTtlMs: 0,
      remoteCacheTtlMs: 0,
      remoteColdWaitMs: 500,
      hostListCacheTtlMs: 0,
      readProcArgv: async () => null,
      execRex: async (args) => {
        const rest = args[0] === "--autostart=false" ? args.slice(1) : args;
        if (rest[0] === "hosts" && rest[1] === "list") {
          return { stdout: JSON.stringify({ hosts: [{ label: "devbox", reachable: true }] }), stderr: "" };
        }
        const isRemote = rest[0] === "-S" && rest[1] === "devbox";
        const sub = isRemote ? rest.slice(2) : rest;
        if (sub[0] === "ls") {
          return {
            stdout: JSON.stringify({ sessions: isRemote ? [{ session_id: "session:rs-1", label: "Remote" }] : [] }),
            stderr: "",
          };
        }
        if (isRemote && sub[0] === "window" && sub[1] === "ls") {
          throw Object.assign(new Error("ssh window ls failed"), { code: 255 });
        }
        return { stdout: "{}", stderr: "" };
      },
    });
    cleanups.push(() => remoteClient.dispose());

    const remoteNonStrict = PaneListResultSchema.parse(await remoteClient.request("pane.list", {}));
    expect(remoteNonStrict.panes).toEqual([]);
    await expect(remoteClient.request("agent.list", { terminal_id: "rex:devbox/block:rb-1" })).rejects.toThrow(
      /ssh window ls failed/,
    );
  });

  it("never freezes an open MuxHarnessSession when local rex layout listing throws transiently; disconnects and recovers on next reconcile", async () => {
    let layoutFailure: Error | null = null;
    let useFallbackBlockLs = false;

    const rexClient = createRexClient({
      home: dir,
      hookStateDir: join(dir, "session-hooks"),
      env: {},
      includeRemoteHosts: false,
      localCacheTtlMs: 0,
      readProcArgv: async () => ["claude", "--resume", "11111111-2222-3333-4444-555555555555"],
      readProcTty: async () => "/dev/pts/9",
      execRex: async (args) => {
        const rest = args[0] === "--autostart=false" ? args.slice(1) : args;
        if (rest[0] === "ls") {
          return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "Work" }] }), stderr: "" };
        }
        if (rest[0] === "window" && rest[1] === "ls") {
          if (layoutFailure && !useFallbackBlockLs) throw layoutFailure;
          return {
            stdout: JSON.stringify({
              active_window_id: "window:w-1",
              windows: [
                {
                  window_id: "window:w-1",
                  label: "Main",
                  focused_block_id: "block:b-1",
                  ...(!useFallbackBlockLs
                    ? {
                        layers: [
                          {
                            blocks: [
                              { block_id: "block:b-1", label: "claude", creator_name: "com.superlogical.terminal" },
                            ],
                          },
                        ],
                      }
                    : {}),
                },
              ],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "ls") {
          if (layoutFailure && useFallbackBlockLs) throw layoutFailure;
          return {
            stdout: JSON.stringify({
              blocks: [
                { block_id: "block:b-1", window_id: "window:w-1", creator_name: "com.superlogical.terminal", label: "claude" },
              ],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest[rest.indexOf("-b") + 2];
          if (method === "pwd") return { stdout: JSON.stringify("file://host/repo"), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify({ title: "Claude" }), stderr: "" };
          if (method === "program_status") {
            return { stdout: JSON.stringify({ records: [{ app: "claude-code", state: "idle" }] }), stderr: "" };
          }
          if (method === "program_resume_records") {
            return {
              stdout: JSON.stringify({
                records: [{ program: "claude", command: ["claude", "--resume", "11111111-2222-3333-4444-555555555555"], chosen: true }],
              }),
              stderr: "",
            };
          }
          if (method === "process") {
            return {
              stdout: JSON.stringify({
                child: { pid: 5000, name: "zsh" },
                foreground: { pid: 5100, name: "claude", argv0: "claude", cwd: "/repo" },
                tty: "/dev/pts/9",
              }),
              stderr: "",
            };
          }
        }
        return { stdout: "{}", stderr: "" };
      },
    });
    cleanups.push(() => rexClient.dispose());

    const request = rexClient.request.bind(rexClient);
    const initialAgents = await listPaneTargets(request, { terminalId: "rex:block:b-1" });
    expect(initialAgents).toHaveLength(1);

    const baseAdapter = makeFakeAdapter(undefined, { id: "claude", binding: "native-ref" });
    const adapter = {
      ...baseAdapter,
      isOccupant: (proc: PaneProcessInfo) => proc.foreground_processes.some((p) => p.name === "claude"),
      inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: `${pid}@inst` }),
    };

    const stream = idleSubscription();
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("s-rex-320", bindingOf(initialAgents[0]!, adapter), {
      adapter,
      listAgents: (signal, terminalId) => listPaneTargets(request, { signal, ...(terminalId ? { terminalId } : {}) }),
      request,
      capabilities: (paneId) => rexClient.capabilities(paneId),
      subscribe: async () => stream,
      emit: (ev) => events.push(ev),
    });
    cleanups.push(() => session.close());

    await session.open(sessionConfig, "skip");
    await session.live.reconcile();
    expect(session.state.outcome).toBe("active");
    expect(session.state.connected).toBe(true);

    // Phase 1: Transient local error on fallback `block ls` -> MUST disconnect, NEVER freeze.
    useFallbackBlockLs = true;
    layoutFailure = Object.assign(new Error("rex block ls IPC failure"), { code: 1, stderr: "internal server error" });
    await session.live.reconcile();
    expect(session.state.outcome).toBe("active");
    expect(session.state.connected).toBe(false);

    // Recover automatically once transient error clears.
    layoutFailure = null;
    await session.live.reconcile();
    expect(session.state.outcome).toBe("active");
    expect(session.state.connected).toBe(true);

    // Phase 2: Transient local error on `window ls` (embedded layers path) -> MUST disconnect, NEVER freeze.
    useFallbackBlockLs = false;
    layoutFailure = Object.assign(new Error("rex window ls timed out"), { code: "ETIMEDOUT", killed: true });
    await session.live.reconcile();
    expect(session.state.outcome).toBe("active");
    expect(session.state.connected).toBe(false);

    // Recover automatically once transient error clears.
    layoutFailure = null;
    await session.live.reconcile();
    expect(session.state.outcome).toBe("active");
    expect(session.state.connected).toBe(true);
    expect(
      events.filter((ev) => ev.type === "session.notice" && /unavailable|read-only/i.test(`${ev.notice.title} ${ev.notice.description ?? ""}`)),
    ).toEqual([]);
  });

  it("does not drop Rex panes as healthy-empty or prune finished-unseen state in mux.overview on local block ls error", async () => {
    let blockLsError: Error | null = null;
    let clock = 100_000;
    const sessionRef = { kind: "id" as const, value: "22222222-3333-4444-5555-666666666666" };

    const rexClient = createRexClient({
      home: dir,
      hookStateDir: join(dir, "overview-hooks"),
      env: {},
      now: () => clock,
      includeRemoteHosts: false,
      localCacheTtlMs: 0,
      readProcArgv: async () => ["claude", "--resume", sessionRef.value],
      readProcTty: async () => "/dev/pts/10",
      execRex: async (args) => {
        const rest = args[0] === "--autostart=false" ? args.slice(1) : args;
        if (rest[0] === "version") return { stdout: JSON.stringify({ rex_version: "1.0.1" }), stderr: "" };
        if (rest[0] === "server" && rest[1] === "status") {
          return { stdout: JSON.stringify({ rex_version: "1.0.1", sessions: 1, blocks: 1 }), stderr: "" };
        }
        if (rest[0] === "ls") {
          return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "Work" }] }), stderr: "" };
        }
        if (rest[0] === "window" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              active_window_id: "window:w-1",
              windows: [{ window_id: "window:w-1", label: "Main", focused_block_id: "block:b-1" }],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "ls") {
          if (blockLsError) throw blockLsError;
          return {
            stdout: JSON.stringify({
              blocks: [
                { block_id: "block:b-1", window_id: "window:w-1", creator_name: "com.superlogical.terminal", label: "claude" },
              ],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest[rest.indexOf("-b") + 2];
          if (method === "pwd") return { stdout: JSON.stringify("file://host/repo"), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify({ title: "Claude" }), stderr: "" };
          if (method === "program_status") {
            return { stdout: JSON.stringify({ records: [{ app: "claude-code", state: "done" }] }), stderr: "" };
          }
          if (method === "program_resume_records") {
            return {
              stdout: JSON.stringify({
                records: [{ program: "claude", command: ["claude", "--resume", sessionRef.value], chosen: true }],
              }),
              stderr: "",
            };
          }
          if (method === "process") {
            return {
              stdout: JSON.stringify({
                child: { pid: 6000, name: "zsh" },
                foreground: { pid: 6100, name: "claude", argv0: "claude", cwd: "/repo" },
                tty: "/dev/pts/10",
              }),
              stderr: "",
            };
          }
        }
        return { stdout: "{}", stderr: "" };
      },
    });
    cleanups.push(() => rexClient.dispose());

    const unseen = new FinishedUnseenStore({ now: () => clock });
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const stop = registerManagementRpcs(
      {
        handle(def: { name: string }, fn: (input: unknown, ctx: unknown) => Promise<unknown>) {
          handlers.set(def.name, fn);
        },
      } as never,
      {
        harnesses,
        rexClient,
        now: () => clock,
        finishedUnseen: unseen,
        readSettings: async () => ({
          piEnabled: true,
          backendMode: "rex",
          notificationsEnabled: false,
        }),
        companionStatus: async () => ({ state: "current" }),
        paseoUsageGuard: async () => ({ configPath: "", usageEnabled: false, safe: true, warning: null }),
        cliVersions: async () => ({ backends: { herdrCore: null, rex: "1.0.1", tmux: null }, agents: {} }),
      },
    );
    cleanups.push(stop);

    const paseo = { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) } };
    const callOverview = async () =>
      (await handlers.get(muxOverviewRpc.name)!({ noAutoStart: false }, { paseo })) as {
        connection: { status: string; error?: string };
        workspaces: Array<{ tabs: Array<{ agents: Array<{ terminalId: string }> }> }>;
      };

    // Baseline healthy overview + mark finished-unseen.
    const ov1 = await callOverview();
    expect(ov1.connection.status).toBe("connected");
    expect(ov1.workspaces.flatMap((w) => w.tabs.flatMap((t) => t.agents)).map((a) => a.terminalId)).toEqual(["rex:block:b-1"]);
    unseen.markTurnCompleted("rex:block:b-1", sessionRef);
    expect(unseen.isUnseen("rex:block:b-1", sessionRef, "claude")).toBe(true);

    // Local `block ls` fails unexpectedly -> overview MUST report unavailable (not connected-empty) and MUST NOT prune unseen state!
    clock += 2_000;
    blockLsError = Object.assign(new Error("rex block ls crashed"), { code: 1, stderr: "unexpected error" });
    const ov2 = await callOverview();
    expect(ov2.connection.status).toBe("unavailable");
    expect(ov2.connection.error).toMatch(/rex block ls crashed/);
    expect(unseen.isUnseen("rex:block:b-1", sessionRef, "claude")).toBe(true);

    // Verify AgentListResultSchema check on recovery.
    clock += 2_000;
    blockLsError = null;
    const recovered = AgentListResultSchema.parse(await rexClient.request("agent.list", {}));
    expect(recovered.agents).toHaveLength(1);
  });
});
