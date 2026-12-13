import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCompositeBackend, type PaneBackendClient } from "../server/backend/composite.js";
import type { AgentInfo, PaneInfo, PaneProcessInfo } from "../server/backend/protocol.js";
import { BackendError } from "../server/backend/types.js";
import { buildDiagnostics } from "../server/diagnostics.js";
import { createHerdrCoreClient } from "../server/herdr-core/client.js";
import { resetLogRateLimitsForTests } from "../server/log.js";
import { observability } from "../server/observability.js";
import { createRexClient } from "../server/rex/client.js";
import { MAX_REMOTE_STALE_FAILURES } from "../server/rex/transport.js";
import { registerManagementRpcs } from "../server/rpc.js";
import { harnesses } from "../server/harness/registry.js";
import { createTmuxClient, TMUX_FIELD_SEP } from "../server/tmux/client.js";
import { diagnosticsSchema, muxDiagnosticsRpc } from "../shared/rpc.js";
import { mockBackendRequest } from "./fake-backend.js";
import { auditPluginLogs, type PluginLogEntryLike } from "./support/e2e-log-gate.js";

const CANARIES = [
  "CANARY_DEDUP_ALPHA_001",
  "CANARY_DEDUP_SCREEN_002",
  "CANARY_DEDUP_ERR_003",
  "CANARY_DEDUP_CMD_004",
] as const;

const SEP = TMUX_FIELD_SEP;

const noChats = {
  agents: {
    list: async () => ({
      entries: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    }),
  },
};

function makePane(overrides: Partial<PaneInfo> = {}): PaneInfo {
  return {
    pane_id: "hc:t1",
    terminal_id: "hc:t1",
    workspace_id: "hc:ws:default",
    tab_id: "hc:tab:default:main",
    focused: false,
    cwd: "/work",
    agent: "claude",
    agent_status: "idle",
    state_labels: {},
    tokens: {},
    revision: 1,
    ...overrides,
  };
}

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "hc:t1",
    pane_id: "hc:t1",
    agent: "claude",
    name: null,
    agent_status: "idle",
    agent_session: null,
    workspace_id: "hc:ws:default",
    tab_id: "hc:tab:default:main",
    focused: false,
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: null,
    cwd: "/work",
    revision: 1,
    ...overrides,
  };
}

function mockBackend(handlers: {
  ping?: () => Promise<{ type: "pong"; version: string; protocol: number; capabilities?: Record<string, unknown> }>;
  request?: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
}): PaneBackendClient {
  const req = handlers.request ?? (async (method: string) => { throw new Error(`unhandled ${method}`); });
  return {
    request: mockBackendRequest((method: string, params: Record<string, unknown> = {}) =>
      method === "ping" && handlers.ping ? handlers.ping() : req(method, params)),
    ping: handlers.ping ?? (async () => ({ type: "pong", version: "1.0.0", protocol: 1 })),
    integrationList: async () => ({ type: "integration_list", integrations: [] }),
    subscribe: () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
  };
}

interface CapturedLogs {
  stdout: string[];
  stderr: string[];
  all: string[];
  toPluginLogEntries(): PluginLogEntryLike[];
}

function captureConsoleLogs(): CapturedLogs {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const all: string[] = [];
  const format = (args: unknown[]) =>
    args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" ");
  const recordStdout = (...args: unknown[]) => {
    const line = format(args);
    stdout.push(line);
    all.push(line);
  };
  const recordStderr = (...args: unknown[]) => {
    const line = format(args);
    stderr.push(line);
    all.push(line);
  };
  vi.spyOn(console, "log").mockImplementation(recordStdout);
  vi.spyOn(console, "info").mockImplementation(recordStdout);
  vi.spyOn(console, "warn").mockImplementation(recordStdout);
  vi.spyOn(console, "debug").mockImplementation(recordStdout);
  vi.spyOn(console, "error").mockImplementation(recordStderr);
  return {
    stdout,
    stderr,
    all,
    toPluginLogEntries(): PluginLogEntryLike[] {
      return [
        { stream: "stdout", message: "Plugin ready" },
        ...stdout.map((message) => ({ stream: "stdout", message })),
        ...stderr.map((message) => ({ stream: "stderr", message })),
      ];
    },
  };
}

const cleanups: Array<() => Promise<void> | void> = [];
let prevDebugEnv: string | undefined;

beforeEach(() => {
  prevDebugEnv = process.env.PASEO_MUX_DEBUG;
  observability.reset();
  resetLogRateLimitsForTests();
});

afterEach(async () => {
  if (prevDebugEnv === undefined) {
    delete process.env.PASEO_MUX_DEBUG;
  } else {
    process.env.PASEO_MUX_DEBUG = prevDebugEnv;
  }
  vi.restoreAllMocks();
  observability.reset();
  resetLogRateLimitsForTests();
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

async function startFakeHcServer(
  handler: (method: string, params: Record<string, unknown>) => Promise<unknown> | unknown,
): Promise<{ socketPath: string }> {
  const dir = await mkdtemp(join(tmpdir(), "hc-obs-dedup-"));
  const socketPath = join(dir, "default.sock");
  const sockets: Socket[] = [];
  const server: Server = createServer((sock) => {
    sockets.push(sock);
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("error", () => {});
    sock.on("data", (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const req = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> };
        if (req.method === "hello") {
          sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { generation: 1, version: "0.1.23" } }) + "\n");
          continue;
        }
        void Promise.resolve()
          .then(() => handler(req.method, req.params ?? {}))
          .then(
            (result) => {
              if (!sock.destroyed) sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\n");
            },
            (err: unknown) => {
              const e = err as { kind?: string; message?: string };
              if (!sock.destroyed) {
                sock.write(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: req.id,
                    error: { code: -32000, message: e.message ?? String(err), data: { kind: e.kind ?? "hc_error" } },
                  }) + "\n",
                );
              }
            },
          );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  cleanups.push(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  return { socketPath };
}

describe("Observability Area 3: cross-backend dedup, partial list failures, and Rex remote evictions (#304)", () => {
  it("records dedup.merged and emits debug dedup_merged when a lower-priority duplicate is merged away", async () => {
    process.env.PASEO_MUX_DEBUG = "dedup";
    const logs = captureConsoleLogs();

    const composite = createCompositeBackend({
      mode: "auto",
      herdrCore: mockBackend({
        request: async (method) => {
          if (method === "pane.list") return { type: "pane_list", panes: [makePane({ pane_id: "hc:t1", terminal_id: "hc:t1" })] };
          if (method === "pane.process_identity") {
            return {
              type: "pane_process_identity",
              pane_id: "hc:t1",
              supported: true,
              remote: false,
              host: null,
              pid: 4201,
              instanceId: "inst-4201",
              tty: "/dev/pts/1",
            };
          }
          throw new Error(`unexpected hc ${method}`);
        },
      }),
      tmux: mockBackend({
        request: async (method) => {
          if (method === "pane.list") {
            return {
              type: "pane_list",
              panes: [makePane({ pane_id: "tmux:%1", terminal_id: "tmux:%1", workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0" })],
            };
          }
          if (method === "pane.process_identity") {
            return {
              type: "pane_process_identity",
              pane_id: "tmux:%1",
              supported: true,
              remote: false,
              host: null,
              pid: 4201,
              instanceId: "inst-4201",
              tty: "/dev/pts/1",
            };
          }
          throw new Error(`unexpected tmux ${method}`);
        },
      }),
    });

    const result = (await composite.request("pane.list")) as { panes: PaneInfo[] };
    expect(result.panes.map((p) => p.pane_id)).toEqual(["hc:t1"]);
    expect(observability.snapshot()?.dedup).toEqual({
      merged: 1,
      keptTtyNull: 0,
      keptProbeTimeout: 0,
      keptProbeError: 0,
      keptIdentityMismatch: 0,
      partialListFailures: 0,
      rexRemoteEvictions: 0,
    });
    expect(
      logs.stdout.some(
        (line) =>
          line.includes("[paseo-mux:dedup]") &&
          line.includes("level=debug") &&
          line.includes("event=dedup_merged") &&
          line.includes("droppedPaneId=tmux:%1") &&
          line.includes("keptPaneId=hc:t1") &&
          line.includes("pid=4201"),
      ),
    ).toBe(true);
    expect(logs.stderr).toEqual([]);
    expect(auditPluginLogs(logs.toPluginLogEntries())).toEqual([]);
  });

  it("classifies probe timeout, probe error, tty_null, and identity_mismatch distinctly without overcounting unrelated panes", async () => {
    const logs = captureConsoleLogs();

    const hcPanes = [
      makePane({ pane_id: "hc:t-timeout", terminal_id: "hc:t-timeout" }),
      makePane({ pane_id: "hc:t-err", terminal_id: "hc:t-err" }),
      makePane({ pane_id: "hc:t-null-tty", terminal_id: "hc:t-null-tty" }),
      makePane({ pane_id: "hc:t-mismatch", terminal_id: "hc:t-mismatch" }),
      makePane({ pane_id: "hc:t-unrelated", terminal_id: "hc:t-unrelated" }),
    ];
    const tmuxPanes = [
      makePane({ pane_id: "tmux:%1", terminal_id: "tmux:%1", workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0" }),
      makePane({ pane_id: "tmux:%2", terminal_id: "tmux:%2", workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0" }),
      makePane({ pane_id: "tmux:%3", terminal_id: "tmux:%3", workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0" }),
    ];

    const composite = createCompositeBackend({
      mode: "auto",
      herdrCore: mockBackend({
        request: async (method, params) => {
          if (method === "pane.list") return { type: "pane_list", panes: hcPanes };
          const paneId = String(params?.pane_id);
          if (method === "pane.process_identity") {
            if (paneId === "hc:t-timeout") {
              throw new DOMException(`probe timed out ${CANARIES[0]}`, "TimeoutError");
            }
            if (paneId === "hc:t-err") {
              throw new BackendError("hc_unavailable", `daemon failure ${CANARIES[2]}`);
            }
            if (paneId === "hc:t-null-tty") {
              return {
                type: "pane_process_identity",
                pane_id: paneId,
                supported: true,
                remote: false,
                host: null,
                pid: 5100,
                instanceId: "inst-5100",
                tty: null,
              };
            }
            if (paneId === "hc:t-mismatch") {
              return {
                type: "pane_process_identity",
                pane_id: paneId,
                supported: true,
                remote: false,
                host: null,
                pid: 5200,
                instanceId: "inst-old",
                tty: "/dev/pts/5",
              };
            }
            if (paneId === "hc:t-unrelated") {
              return {
                type: "pane_process_identity",
                pane_id: paneId,
                supported: true,
                remote: false,
                host: null,
                pid: 5900,
                instanceId: "inst-5900",
                tty: "/dev/pts/9",
              };
            }
          }
          if (method === "pane.process_info" && paneId === "hc:t-err") {
            throw new BackendError("hc_unavailable", `fallback failure ${CANARIES[2]}`);
          }
          throw new Error(`unexpected hc ${method} ${paneId}`);
        },
      }),
      tmux: mockBackend({
        request: async (method, params) => {
          if (method === "pane.list") return { type: "pane_list", panes: tmuxPanes };
          const paneId = String(params?.pane_id);
          if (method === "pane.process_identity") {
            if (paneId === "tmux:%1") {
              // Same PID as hc:t-null-tty, non-null tty -> must NOT double-count as keptIdentityMismatch.
              return {
                type: "pane_process_identity",
                pane_id: paneId,
                supported: true,
                remote: false,
                host: null,
                pid: 5100,
                instanceId: "inst-5100",
                tty: "/dev/pts/4",
              };
            }
            if (paneId === "tmux:%2") {
              // Same PID + host + tty as hc:t-mismatch, different instanceId -> keptIdentityMismatch.
              return {
                type: "pane_process_identity",
                pane_id: paneId,
                supported: true,
                remote: false,
                host: null,
                pid: 5200,
                instanceId: "inst-new",
                tty: "/dev/pts/5",
              };
            }
            if (paneId === "tmux:%3") {
              // Completely unrelated pane -> zero dedup keep warnings/counters.
              return {
                type: "pane_process_identity",
                pane_id: paneId,
                supported: true,
                remote: false,
                host: null,
                pid: 6000,
                instanceId: "inst-6000",
                tty: "/dev/pts/10",
              };
            }
          }
          throw new Error(`unexpected tmux ${method} ${paneId}`);
        },
      }),
    });

    const result = (await composite.request("pane.list")) as { panes: PaneInfo[] };
    expect(result.panes).toHaveLength(hcPanes.length + tmuxPanes.length);

    expect(observability.snapshot()?.dedup).toEqual({
      merged: 0,
      keptTtyNull: 1,
      keptProbeTimeout: 1,
      keptProbeError: 1,
      keptIdentityMismatch: 1,
      partialListFailures: 0,
      rexRemoteEvictions: 0,
    });

    expect(
      logs.stdout.some(
        (l) =>
          l.includes("[paseo-mux:dedup]") &&
          l.includes("event=dedup_probe_failed") &&
          l.includes("paneId=hc:t-timeout") &&
          l.includes("reason=probe_timeout"),
      ),
    ).toBe(true);
    expect(
      logs.stdout.some(
        (l) =>
          l.includes("[paseo-mux:dedup]") &&
          l.includes("event=dedup_kept_duplicate") &&
          l.includes("paneId=hc:t-timeout") &&
          l.includes("reason=probe_timeout"),
      ),
    ).toBe(true);
    expect(
      logs.stdout.some(
        (l) =>
          l.includes("[paseo-mux:dedup]") &&
          l.includes("event=dedup_kept_duplicate") &&
          l.includes("paneId=hc:t-err") &&
          l.includes("reason=probe_error") &&
          l.includes("backendErrorCode=hc_unavailable"),
      ),
    ).toBe(true);
    expect(
      logs.stdout.some(
        (l) =>
          l.includes("[paseo-mux:dedup]") &&
          l.includes("event=dedup_kept_duplicate") &&
          l.includes("paneId=hc:t-null-tty") &&
          l.includes("reason=tty_null") &&
          l.includes("pid=5100") &&
          l.includes("remote=false"),
      ),
    ).toBe(true);
    expect(
      logs.stdout.some(
        (l) =>
          l.includes("[paseo-mux:dedup]") &&
          l.includes("event=dedup_kept_duplicate") &&
          l.includes("paneId=tmux:%2") &&
          l.includes("otherPaneId=hc:t-mismatch") &&
          l.includes("reason=identity_mismatch") &&
          l.includes("pid=5200"),
      ),
    ).toBe(true);
    // Unrelated pane must not appear in any warning.
    expect(logs.all.some((l) => l.includes("tmux:%3"))).toBe(false);
    for (const canary of CANARIES) {
      expect(logs.all.join("\n")).not.toContain(canary);
    }
    expect(logs.stderr).toEqual([]);
    expect(auditPluginLogs(logs.toPluginLogEntries())).toEqual([]);
  });

  it("does not emit dedup probes or counters when only a single backend has items", async () => {
    const logs = captureConsoleLogs();
    const probeSpy = vi.fn();

    const composite = createCompositeBackend({
      mode: "auto",
      herdrCore: mockBackend({
        request: async (method) => {
          if (method === "pane.list") return { type: "pane_list", panes: [makePane({ pane_id: "hc:t1" })] };
          probeSpy(method);
          throw new Error(`unexpected ${method}`);
        },
      }),
      tmux: mockBackend({
        request: async (method) => {
          if (method === "pane.list") return { type: "pane_list", panes: [] };
          probeSpy(method);
          throw new Error(`unexpected ${method}`);
        },
      }),
    });

    const result = (await composite.request("pane.list")) as { panes: PaneInfo[] };
    expect(result.panes).toHaveLength(1);
    expect(probeSpy).not.toHaveBeenCalled();
    expect(observability.snapshot()).toBeUndefined();
    expect(logs.all).toEqual([]);
  });

  it("records partialListFailures and logs backend_partial_list_failed + targeted_list_fallback", async () => {
    process.env.PASEO_MUX_DEBUG = "backend";
    const logs = captureConsoleLogs();

    const composite = createCompositeBackend({
      mode: "auto",
      herdrCore: mockBackend({
        request: async (method) => {
          if (method === "pane.list" || method === "agent.list") {
            throw new BackendError("hc_not_running", `socket missing ${CANARIES[2]}`);
          }
          throw new Error(`unexpected hc ${method}`);
        },
      }),
      tmux: mockBackend({
        request: async (method) => {
          if (method === "pane.list") {
            return {
              type: "pane_list",
              panes: [makePane({ pane_id: "tmux:%1", terminal_id: "tmux:%1", workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0" })],
            };
          }
          if (method === "agent.list") {
            return {
              type: "agent_list",
              agents: [makeAgent({ pane_id: "tmux:%1", terminal_id: "tmux:%1", workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0" })],
            };
          }
          throw new Error(`unexpected tmux ${method}`);
        },
      }),
    });

    const panes = (await composite.request("pane.list")) as { panes: PaneInfo[] };
    expect(panes.panes).toHaveLength(1);
    expect(observability.snapshot()?.dedup?.partialListFailures).toBe(1);
    expect(
      logs.stdout.some(
        (l) =>
          l.includes("[paseo-mux:backend]") &&
          l.includes("level=warn") &&
          l.includes("event=backend_partial_list_failed") &&
          l.includes("method=pane.list") &&
          l.includes("backend=herdr-core") &&
          l.includes("backendErrorCode=hc_not_running") &&
          l.includes("succeededCount=1"),
      ),
    ).toBe(true);

    // Targeted agent.list on tmux falls back cleanly when higher-priority herdr-core rejects.
    const targeted = (await composite.request("agent.list", { terminal_id: "tmux:%1" })) as { agents: AgentInfo[] };
    expect(targeted.agents).toHaveLength(1);
    expect(
      logs.stdout.some(
        (l) =>
          l.includes("[paseo-mux:backend]") &&
          l.includes("level=debug") &&
          l.includes("event=targeted_list_fallback") &&
          l.includes("backend=herdr-core") &&
          l.includes("backendErrorCode=hc_not_running"),
      ),
    ).toBe(true);
    expect(logs.all.join("\n")).not.toContain(CANARIES[2]);
    expect(logs.stderr).toEqual([]);
    expect(auditPluginLogs(logs.toPluginLogEntries())).toEqual([]);
  });

  it("records rexRemoteEvictions and logs rex_remote_fetch_failed / rex_remote_evicted after MAX_REMOTE_STALE_FAILURES", async () => {
    const logs = captureConsoleLogs();
    const dir = await mkdtemp(join(tmpdir(), "rex-obs-evict-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    let clock = 100_000;
    const remoteHost = "dev@remote.example.com";
    let remoteLsErr: Error | null = null;
    let hostsListErr: Error | null = null;

    const client = createRexClient({
      home: dir,
      env: {},
      now: () => clock,
      localCacheTtlMs: 1_500,
      remoteCacheTtlMs: 5_000,
      remoteMaxStaleMs: 60_000,
      hostListCacheTtlMs: 60_000,
      remoteColdWaitMs: 50,
      execRex: async (args) => {
        const hostIdx = args.indexOf("-S");
        const host = hostIdx !== -1 ? (args[hostIdx + 1] ?? null) : null;
        const rest = args.filter(
          (arg, i) => arg !== "--autostart=false" && arg !== "-S" && (hostIdx === -1 || i !== hostIdx + 1),
        );
        if (!host) {
          if (rest[0] === "hosts") {
            if (hostsListErr) throw hostsListErr;
            return { stdout: JSON.stringify({ hosts: [{ host: { label: remoteHost } }] }), stderr: "" };
          }
          if (rest[0] === "ls") return { stdout: JSON.stringify({ sessions: [] }), stderr: "" };
          return { stdout: "{}", stderr: "" };
        }
        if (rest[0] === "ls") {
          if (remoteLsErr) throw remoteLsErr;
          return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "ws" }] }), stderr: "" };
        }
        if (rest[0] === "window") {
          return {
            stdout: JSON.stringify({
              windows: [
                {
                  window_id: "window:w-1",
                  label: "Main",
                  focused_block_id: "block:b-1",
                  layers: [{ blocks: [{ block_id: "block:b-1", label: "claude", creator_name: "com.superlogical.terminal" }] }],
                },
              ],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest[rest.indexOf("-b") + 2];
          if (method === "process") {
            return {
              stdout: JSON.stringify({
                child: { pid: 5000, name: "zsh" },
                foreground: { pid: 5100, name: "claude", argv0: "claude", argv: ["claude"], cwd: "/srv/app" },
                tty: "/dev/pts/4",
              }),
              stderr: "",
            };
          }
          if (method === "program_status") {
            return { stdout: JSON.stringify({ records: [{ app: "claude", state: "idle", title: CANARIES[1] }] }), stderr: "" };
          }
          if (method === "pwd") return { stdout: JSON.stringify({ pwd: "file://remote.example.com/srv/app" }), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify({ title: CANARIES[1] }), stderr: "" };
          return { stdout: JSON.stringify({ records: [] }), stderr: "" };
        }
        return { stdout: "{}", stderr: "" };
      },
    });
    cleanups.push(() => client.dispose());

    // 1. Warm the remote host cache.
    const warm = (await client.request("pane.list", {})) as { panes: PaneInfo[] };
    expect(warm.panes).toHaveLength(1);
    expect(observability.snapshot()?.dedup).toBeUndefined();

    // 2. Fail SSH 3 consecutive times past TTL (using startRemoteHostFetch via stale-while-revalidate).
    remoteLsErr = new BackendError("rex_ssh_failed", `ssh broken pipe ${CANARIES[2]}`);
    for (let attempt = 1; attempt < MAX_REMOTE_STALE_FAILURES; attempt++) {
      clock += 6_000;
      const stale = (await client.request("pane.list", {})) as { panes: PaneInfo[] };
      expect(stale.panes).toHaveLength(1);
      // Let background refresh settle before advancing clock.
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(observability.snapshot()?.dedup?.rexRemoteEvictions ?? 0).toBe(0);
    expect(
      logs.stdout.some(
        (l) =>
          l.includes("[paseo-mux:backend]") &&
          l.includes("event=rex_remote_fetch_failed") &&
          l.includes(`host=${remoteHost}`) &&
          l.includes("evicted=false"),
      ),
    ).toBe(true);

    // 3. Failure #3 (= MAX_REMOTE_STALE_FAILURES): evicts remote host snapshot!
    clock += 6_000;
    await client.request("pane.list", {});
    await new Promise((r) => setTimeout(r, 10));
    expect(observability.snapshot()?.dedup?.rexRemoteEvictions).toBe(1);
    expect(
      logs.stdout.some(
        (l) =>
          l.includes("[paseo-mux:backend]") &&
          l.includes("event=rex_remote_evicted") &&
          l.includes(`host=${remoteHost}`) &&
          l.includes("failures=3"),
      ),
    ).toBe(true);

    // 4. Subsequent failure #4 while already evicted must NOT double-count rexRemoteEvictions.
    clock += 6_000;
    const evictedList = (await client.request("pane.list", {})) as { panes: PaneInfo[] };
    expect(evictedList.panes).toEqual([]);
    await new Promise((r) => setTimeout(r, 10));
    expect(observability.snapshot()?.dedup?.rexRemoteEvictions).toBe(1);

    // 5. Hosts list failure emits rex_remote_snapshot_error.
    clock += 65_000;
    hostsListErr = new BackendError("rex_failed", `hosts list boom ${CANARIES[3]}`);
    await client.request("pane.list", {});
    expect(
      logs.stdout.some(
        (l) =>
          l.includes("[paseo-mux:backend]") &&
          l.includes("event=rex_remote_snapshot_error") &&
          l.includes("reason=hosts_list_failed"),
      ),
    ).toBe(true);

    for (const canary of CANARIES) {
      expect(logs.all.join("\n")).not.toContain(canary);
    }
    expect(logs.stderr).toEqual([]);
    expect(auditPluginLogs(logs.toPluginLogEntries())).toEqual([]);
  });

  it("emits sibling snapshot logs in herdr-core (hc_tty_resolve_failed, hc_spaces_fetch_failed) and tmux (tmux_pane_stale_foreground_unknown, tmux_capture_pane_failed) without leaking canaries", async () => {
    process.env.PASEO_MUX_DEBUG = "backend";
    const logs = captureConsoleLogs();

    // herdr-core sibling
    const { socketPath } = await startFakeHcServer(async (method) => {
      if (method === "doc.get") {
        throw { kind: "hc_doc_error", message: `spaces fail ${CANARIES[2]}` };
      }
      if (method === "terminal.list") {
        return {
          terminals: [
            {
              address: "t1",
              pid: 700,
              cwd: "/work",
              state: "live",
              turn: 1,
              title: CANARIES[0],
              labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
              status: { app: "claude-code", state: "idle" },
              foreground: { pid: 701, name: "claude", argv: ["claude", CANARIES[3]], cwd: "/work" },
            },
          ],
        };
      }
      return {};
    });

    const hcClient = createHerdrCoreClient({
      socketPath,
      resolveTty: async () => {
        throw Object.assign(new Error(`readlink failed ${CANARIES[2]}`), { code: "EACCES" });
      },
      home: tmpdir(),
      env: {},
    });
    cleanups.push(() => hcClient.dispose());

    await hcClient.listWorkspaces();
    await hcClient.paneProcessInfo("hc:t1", {}, true);
    expect(
      logs.stdout.some(
        (l) =>
          l.includes("[paseo-mux:backend]") &&
          l.includes("level=warn") &&
          l.includes("event=hc_spaces_fetch_failed"),
      ),
    ).toBe(true);
    expect(
      logs.stdout.some(
        (l) =>
          l.includes("[paseo-mux:backend]") &&
          l.includes("level=debug") &&
          l.includes("event=hc_tty_resolve_failed") &&
          l.includes("backendErrorCode=EACCES"),
      ),
    ).toBe(true);

    // tmux sibling
    let clock = 50_000;
    let unknownFg = false;
    const tmuxClient = createTmuxClient({
      now: () => clock,
      hookStore: { stateDir: join(tmpdir(), "nonexistent-obs-tmux-hooks"), home: tmpdir(), env: {} },
      execTmux: async (args) => {
        if (args[0] === "list-panes") {
          return {
            stdout: [`%1`, `$0`, `dev`, `@0`, `main`, `0`, `1`, `/repo`, `100`, `/dev/pts/1`, `claude`, CANARIES[0]].join(SEP) + "\n",
            stderr: "",
          };
        }
        if (args[0] === "capture-pane") {
          throw new BackendError("tmux_capture_err", `capture failed ${CANARIES[1]}`);
        }
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed): Promise<PaneProcessInfo> => {
        if (unknownFg) {
          return {
            pane_id: seed.paneId,
            shell_pid: 100,
            foreground_process_group_id: null,
            foreground_unknown: true,
            tty: seed.paneTty,
            foreground_processes: [],
          };
        }
        return {
          pane_id: seed.paneId,
          shell_pid: 100,
          foreground_process_group_id: 101,
          tty: seed.paneTty,
          foreground_processes: [{ pid: 101, name: "claude", argv0: "claude", argv: ["claude", CANARIES[3]], cmdline: `claude ${CANARIES[3]}`, cwd: "/repo" }],
        };
      },
    });
    cleanups.push(() => tmuxClient.dispose());

    await tmuxClient.agentList();
    unknownFg = true;
    clock += 5_000;
    await tmuxClient.agentList();

    expect(
      logs.stdout.some(
        (l) =>
          l.includes("[paseo-mux:backend]") &&
          l.includes("level=debug") &&
          l.includes("event=tmux_capture_pane_failed") &&
          l.includes("paneId=tmux:%1") &&
          l.includes("backendErrorCode=tmux_capture_err"),
      ),
    ).toBe(true);
    expect(
      logs.stdout.some(
        (l) =>
          l.includes("[paseo-mux:backend]") &&
          l.includes("level=debug") &&
          l.includes("event=tmux_pane_stale_foreground_unknown") &&
          l.includes("paneId=tmux:%1"),
      ),
    ).toBe(true);

    for (const canary of CANARIES) {
      expect(logs.all.join("\n")).not.toContain(canary);
    }
    expect(logs.stderr).toEqual([]);
    expect(auditPluginLogs(logs.toPluginLogEntries())).toEqual([]);
  });

  it("populates mux.diagnostics agents[] metadata (agent, status, plain, pid, tty) and observability.dedup without leaking canaries", async () => {
    const logs = captureConsoleLogs();
    observability.recordDedup("merged");
    observability.recordDedup("kept_tty_null");
    observability.recordPartialListFailure();
    observability.recordRexRemoteEviction();

    const hcClient = mockBackend({
      ping: async () => ({ type: "pong", version: "0.2.0", protocol: 1, capabilities: { terminals: 2 } }),
      request: async (method, params) => {
        if (method === "agent.list") {
          return {
            type: "agent_list",
            agents: [
              makeAgent({
                pane_id: "hc:t1",
                terminal_id: "hc:t1",
                agent: "claude",
                agent_status: "idle",
                title: CANARIES[0],
              }),
              makeAgent({
                pane_id: "hc:t2",
                terminal_id: "hc:t2",
                agent: "codex",
                agent_status: "working",
                title: CANARIES[1],
              }),
            ],
          };
        }
        if (method === "pane.process_info") {
          const paneId = String(params?.pane_id);
          if (paneId === "hc:t1") {
            return {
              type: "pane_process_info",
              process_info: {
                pane_id: "hc:t1",
                shell_pid: 2000,
                foreground_process_group_id: 2001,
                tty: "/dev/pts/7",
                foreground_processes: [{ pid: 2001, name: "claude", cmdline: CANARIES[3] }],
              },
            };
          }
          if (paneId === "hc:t2") {
            return {
              type: "pane_process_info",
              process_info: {
                pane_id: "hc:t2",
                shell_pid: 3000,
                foreground_process_group_id: 3001,
                tty: null,
                foreground_processes: [{ pid: 3001, name: "codex", cmdline: CANARIES[3] }],
              },
            };
          }
        }
        if (method === "integration.list") return { type: "integration_list", integrations: [] };
        throw new Error(`unexpected hc ${method}`);
      },
    });

    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const stop = registerManagementRpcs(
      { handle: ((c: { name: string }, h: (i: unknown, x: unknown) => Promise<unknown>) => { handlers.set(c.name, h); }) as never },
      {
        readSettings: async () => ({ piEnabled: true, backendMode: "herdr-core" }),
        harnesses,
        herdrCoreClient: hcClient,
        paseoUsageGuard: async () => ({ configPath: "/Users/alice/.paseo/config.json", usageEnabled: false, safe: true, warning: null }),
        companionStatus: async () => ({ state: "current" }),
        cliVersions: async () => ({ backends: { herdrCore: "0.2.0", rex: null, tmux: null }, agents: {} }),
        readObservabilityDiagnostics: () => observability.snapshot(),
        homedir: () => "/Users/alice",
        env: {},
      },
    );
    cleanups.push(stop);

    const diag = diagnosticsSchema.parse(await handlers.get(muxDiagnosticsRpc.name)!({}, { paseo: noChats }));
    expect(diag.agents).toEqual([
      {
        paneId: "hc:t1",
        inputReady: null,
        inputMode: null,
        agent: "claude",
        status: "idle",
        plain: false,
        finishedUnseen: false,
        pid: 2001,
        tty: "/dev/pts/7",
      },
      {
        paneId: "hc:t2",
        inputReady: null,
        inputMode: null,
        agent: "codex",
        status: "working",
        plain: false,
        finishedUnseen: false,
        pid: 3001,
        tty: null,
      },
    ]);
    expect(diag.counts).toEqual({ agents: 2, inputReady: 0, degraded: 0, readOnly: 0, unknown: 2 });
    expect(diag.observability?.dedup).toEqual({
      merged: 1,
      keptTtyNull: 1,
      keptProbeTimeout: 0,
      keptProbeError: 0,
      keptIdentityMismatch: 0,
      partialListFailures: 1,
      rexRemoteEvictions: 1,
    });

    const built = buildDiagnostics({
      pluginVersion: "0.4.0",
      piEnabled: true,
      backend: { connected: true, version: "0.2.0", error: null },
      companion: { state: "current" },
      observability: observability.snapshot(),
      agents: diag.agents,
    });
    const combined = `${JSON.stringify(diag)}\n${JSON.stringify(built)}\n${logs.all.join("\n")}`;
    for (const canary of CANARIES) {
      expect(combined).not.toContain(canary);
    }
    expect(logs.stderr).toEqual([]);
    expect(auditPluginLogs(logs.toPluginLogEntries())).toEqual([]);
  });
});
