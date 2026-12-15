import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { createCompositeBackend, type PaneBackendClient } from "../server/backend/composite.js";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import type { AgentInfo, PaneProcessIdentityResult } from "../server/backend/protocol.js";
import type { BackendSubscription } from "../server/backend/types.js";
import { bindingOf } from "../server/binding.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { piAdapter as realPiAdapter } from "../server/harness/pi/adapter.js";
import { createHerdrCoreClient } from "../server/herdr-core/client.js";
import { RestartError, restartAgent } from "../server/restart.js";
import { createRexClient } from "../server/rex/client.js";
import { MuxHarnessSession } from "../server/session.js";
import { createTmuxClient, TMUX_FIELD_SEP } from "../server/tmux/client.js";
import { muxAgentRestartRpc } from "../shared/rpc.js";
import { FakeBackend, mockBackendRequest } from "./fake-backend.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { registerSocketRpcs } from "./support/socket-backend.js";
import { SocketBackendClient } from "./support/socket-backend-client.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function emptySubscription(): BackendSubscription {
  return {
    [Symbol.asyncIterator]: async function* () {},
    close() {},
  };
}

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "hc:m/t1",
    pane_id: "hc:m/t1",
    agent: "claude",
    name: "remote-agent",
    agent_status: "idle",
    agent_session: { source: "hc:claude", agent: "claude", kind: "id", value: "11111111-2222-4333-8444-555555555555" },
    workspace_id: "hc:ws:default",
    tab_id: "hc:tab:default:main",
    focused: true,
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 0,
    completion_seq: null,
    cwd: "/work",
    revision: 1,
    ...overrides,
  };
}

const REMOTE_CAPABLE: BackendCapabilities = {
  closePane: false,
  processIdentity: { local: true, remote: true },
  guardedWrite: "best-effort",
  terminalAttach: false,
  ansiScreenRead: false,
};

const LOCAL_ONLY_CAPABLE: BackendCapabilities = {
  closePane: false,
  processIdentity: { local: true, remote: false },
  guardedWrite: "best-effort",
  terminalAttach: false,
  ansiScreenRead: false,
};

describe("Stage C3 (#16 + #25 H): BackendCapabilities & inspectProcessIdentity contract", () => {
  describe("BackendCapabilities descriptors & CompositePaneBackend resolution", () => {
    it("reports accurate capabilities on tmux, rex, herdr-core, and CompositeBackendClient (per paneId and aggregate)", () => {
      const hc = createHerdrCoreClient({ socketPath: "/tmp/unused.sock", home: "/tmp", env: {} });
      const rex = createRexClient({ execRex: async () => ({ stdout: "", stderr: "" }) });
      const tmux = createTmuxClient({ execTmux: async () => ({ stdout: "", stderr: "" }) });

      expect(hc.capabilities()).toEqual({
        closePane: true,
        processIdentity: { local: true, remote: false },
        guardedWrite: "best-effort",
        terminalAttach: true,
        ansiScreenRead: false,
        nativeInterrupt: true,
        liveSessionRef: true,
        requireRecognisedInputBox: true,
      });
      expect(hc.capabilities("hc:box/t1")).toEqual({
        closePane: true,
        processIdentity: { local: true, remote: false },
        guardedWrite: "best-effort",
        terminalAttach: true,
        ansiScreenRead: false,
        nativeInterrupt: true,
        liveSessionRef: false,
        requireRecognisedInputBox: true,
      });
      expect(rex.capabilities()).toEqual({
        closePane: true,
        processIdentity: { local: true, remote: false },
        guardedWrite: "best-effort",
        terminalAttach: false,
        ansiScreenRead: true,
        nativeInterrupt: false,
        liveSessionRef: true,
      });
      expect(tmux.capabilities()).toEqual({
        closePane: true,
        processIdentity: { local: true, remote: false },
        guardedWrite: "best-effort",
        terminalAttach: true,
        ansiScreenRead: true,
        nativeInterrupt: false,
        liveSessionRef: false,
        requireRecognisedInputBox: false,
      });

      const remoteCapableRex: PaneBackendClient = {
        capabilities: () => ({
          closePane: true,
          processIdentity: { local: true, remote: true },
          guardedWrite: "atomic",
          terminalAttach: false,
          ansiScreenRead: true,
          nativeInterrupt: false,
          liveSessionRef: true,
        }),
        request: mockBackendRequest(async () => ({ type: "ok" })),
        ping: async () => ({ type: "pong", version: "1.0.1", protocol: 1 }),
        integrationList: async () => ({ type: "integration_list", integrations: [] }),
        subscribe: emptySubscription,
      };

      const composite = createCompositeBackend({
        mode: "auto",
        herdrCore: hc,
        rex: remoteCapableRex,
        tmux,
      });

      // Per-paneId capability routing
      expect(composite.capabilities("hc:t1")).toEqual({
        closePane: true,
        processIdentity: { local: true, remote: false },
        guardedWrite: "best-effort",
        terminalAttach: true,
        ansiScreenRead: false,
        nativeInterrupt: true,
        liveSessionRef: true,
        requireRecognisedInputBox: true,
      });
      expect(composite.capabilities("hc:box/t1")).toEqual({
        closePane: true,
        processIdentity: { local: true, remote: false },
        guardedWrite: "best-effort",
        terminalAttach: true,
        ansiScreenRead: false,
        nativeInterrupt: true,
        liveSessionRef: false,
        requireRecognisedInputBox: true,
      });
      expect(composite.capabilities("rex:host-a/block:b1")).toEqual({
        closePane: true,
        processIdentity: { local: true, remote: true },
        guardedWrite: "atomic",
        terminalAttach: false,
        ansiScreenRead: true,
        nativeInterrupt: false,
        liveSessionRef: true,
      });
      expect(composite.capabilities("tmux:%1")).toEqual({
        closePane: true,
        processIdentity: { local: true, remote: false },
        guardedWrite: "best-effort",
        terminalAttach: true,
        ansiScreenRead: true,
        nativeInterrupt: false,
        liveSessionRef: false,
        requireRecognisedInputBox: false,
      });

      // Aggregate capability across enabled backends
      expect(composite.capabilities()).toEqual({
        closePane: true,
        processIdentity: { local: true, remote: true },
        guardedWrite: "atomic",
        terminalAttach: true,
        ansiScreenRead: true,
        nativeInterrupt: true,
        liveSessionRef: true,
        requireRecognisedInputBox: true,
      });

      // Disabled backend returns conservative none capabilities for its paneId
      const tmuxOnly = createCompositeBackend({ mode: "tmux", herdrCore: hc, rex: remoteCapableRex, tmux });
      expect(tmuxOnly.capabilities("rex:block:b1")).toEqual({
        closePane: false,
        processIdentity: { local: false, remote: false },
        guardedWrite: "none",
        terminalAttach: false,
        ansiScreenRead: false,
        nativeInterrupt: false,
        liveSessionRef: false,
        requireRecognisedInputBox: false,
      });
      expect(tmuxOnly.capabilities()).toEqual({
        closePane: true,
        processIdentity: { local: true, remote: false },
        guardedWrite: "best-effort",
        terminalAttach: true,
        ansiScreenRead: true,
        nativeInterrupt: false,
        liveSessionRef: false,
        requireRecognisedInputBox: false,
      });
    });

    it("resolves per-pane liveSessionRef on default slot capabilities when a mock backend omits capabilities()", () => {
      const bareClient = (): PaneBackendClient => ({
        request: mockBackendRequest(async () => ({ type: "ok" })),
        ping: async () => ({ type: "pong", version: "1.0.0", protocol: 1 }),
        integrationList: async () => ({ type: "integration_list", integrations: [] }),
        subscribe: emptySubscription,
      });
      const composite = createCompositeBackend({
        mode: "auto",
        herdrCore: bareClient(),
        rex: bareClient(),
        tmux: bareClient(),
      });

      expect(composite.capabilities("hc:t1").liveSessionRef).toBe(true);
      expect(composite.capabilities("hc:box/t1").liveSessionRef).toBe(false);
      expect(composite.capabilities("rex:block:b1").liveSessionRef).toBe(true);
      expect(composite.capabilities("rex:box/block:b1").liveSessionRef).toBe(true);
      expect(composite.capabilities("tmux:%1").liveSessionRef).toBe(false);
      expect(composite.capabilities().liveSessionRef).toBe(true);
    });

    it("RexClient tracks local --restore=false, api_revision < 24, and per-host program_resume_records support (#281)", async () => {
      let serverRunning = true;
      let apiRevision = 31;
      let serverArgv: string[] | null = ["rex", "server", "run", "--restore=false", "--no-fs"];
      const rex = createRexClient({
        execRex: async (args) => {
          if (args.includes("version")) return { stdout: JSON.stringify({ rex_version: "1.0.1" }), stderr: "" };
          if (args.includes("server") && args.includes("status")) {
            if (!serverRunning) {
              const err = Object.assign(new Error("server unreachable"), { code: 4 });
              throw err;
            }
            return {
              stdout: JSON.stringify({
                pid: 4242,
                rex_version: "1.0.1",
                api_revision: apiRevision,
                session_count: 1,
                block_count: 1,
              }),
              stderr: "",
            };
          }
          return { stdout: "{}", stderr: "" };
        },
        readProcArgv: async (pid) => (pid === 4242 ? serverArgv : null),
      });

      // Before any status probe, default is optimistic true.
      expect(rex.capabilities().liveSessionRef).toBe(true);
      expect(rex.capabilities("rex:block:b1").liveSessionRef).toBe(true);
      expect(rex.capabilities("rex:box/block:b1").liveSessionRef).toBe(true);

      // Local --restore=false flips local panes to false, leaving remote panes unaffected.
      await rex.ping();
      expect(rex.capabilities().liveSessionRef).toBe(false);
      expect(rex.capabilities("rex:block:b1").liveSessionRef).toBe(false);
      expect(rex.capabilities("rex:box/block:b1").liveSessionRef).toBe(true);

      // Last --restore flag before `--` wins (`--restore=false --restore=true` -> enabled; `-- --restore=false` ignored).
      serverArgv = ["rex", "server", "run", "--restore=false", "--restore=true", "--", "--restore=false"];
      await rex.rexStatus();
      expect(rex.capabilities("rex:block:b1").liveSessionRef).toBe(true);

      // Case-insensitive `--restore=0` / `--restore=F` disable restore.
      serverArgv = ["rex", "server", "run", "--restore=F"];
      await rex.rexStatus();
      expect(rex.capabilities("rex:block:b1").liveSessionRef).toBe(false);

      // Server stopping resets localRestoreDisabled to unknown -> true.
      serverRunning = false;
      await rex.rexStatus();
      expect(rex.capabilities("rex:block:b1").liveSessionRef).toBe(true);

      // Old Rex server (`api_revision < 24`) disables local liveSessionRef, leaving remote panes true.
      serverRunning = true;
      apiRevision = 23;
      serverArgv = ["rex", "server", "run"];
      await rex.rexStatus();
      expect(rex.capabilities("rex:block:b1").liveSessionRef).toBe(false);
      expect(rex.capabilities("rex:box/block:b1").liveSessionRef).toBe(true);

      // Upgrade to `api_revision >= 24` restores local liveSessionRef.
      apiRevision = 24;
      await rex.rexStatus();
      expect(rex.capabilities("rex:block:b1").liveSessionRef).toBe(true);

      rex.dispose();
    });

    it("RexClient marks a remote host's liveSessionRef false when program_resume_records returns method_not_found (#281)", async () => {
      let remoteResumeSupported = false;
      const rex = createRexClient({
        includeRemoteHosts: true,
        execRex: async (args) => {
          const serverIdx = args.indexOf("-S");
          const host = serverIdx >= 0 ? args[serverIdx + 1] : null;
          const rest = args.filter((a, i) => a !== "--autostart=false" && a !== "-S" && i !== serverIdx + 1);
          if (rest[0] === "hosts") {
            return { stdout: JSON.stringify({ hosts: [{ label: "box" }] }), stderr: "" };
          }
          if (rest[0] === "ls") {
            return {
              stdout: JSON.stringify({
                sessions: host === "box" ? [{ session_id: "session:s-remote", label: "remote" }] : [],
              }),
              stderr: "",
            };
          }
          if (rest[0] === "window" && rest[1] === "ls") {
            return {
              stdout: JSON.stringify({
                active_window_id: "window:w-remote",
                windows: [
                  {
                    window_id: "window:w-remote",
                    label: "main",
                    focused_block_id: "block:b-remote",
                    layers: [
                      {
                        blocks: [
                          {
                            block_id: "block:b-remote",
                            creator_name: "com.superlogical.terminal",
                            label: "codex",
                          },
                        ],
                      },
                    ],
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
                  child: { pid: 100, name: "bash" },
                  foreground: { pid: 200, name: "codex", argv: ["codex"] },
                }),
                stderr: "",
              };
            }
            if (method === "pwd") return { stdout: JSON.stringify({ pwd: "/repo" }), stderr: "" };
            if (method === "title") return { stdout: JSON.stringify({ title: "Codex" }), stderr: "" };
            if (method === "program_status") {
              return { stdout: JSON.stringify({ records: [{ app: "codex", state: "idle" }] }), stderr: "" };
            }
            if (method === "program_resume_records") {
              if (!remoteResumeSupported) {
                const err = Object.assign(new Error("method_not_found"), { stderr: "no handler for method program_resume_records" });
                throw err;
              }
              return { stdout: JSON.stringify({ records: [] }), stderr: "" };
            }
          }
          return { stdout: "{}", stderr: "" };
        },
      });

      expect(rex.capabilities("rex:block:b-local").liveSessionRef).toBe(true);
      expect(rex.capabilities("rex:box/block:b-remote").liveSessionRef).toBe(true);

      await rex.agentList({}, "rex:box/block:b-remote");
      expect(rex.capabilities("rex:box/block:b-remote").liveSessionRef).toBe(false);
      expect(rex.capabilities("rex:block:b-local").liveSessionRef).toBe(true);

      // Recovers once the remote server answers `program_resume_records` cleanly.
      remoteResumeSupported = true;
      await rex.agentList({}, "rex:box/block:b-remote");
      expect(rex.capabilities("rex:box/block:b-remote").liveSessionRef).toBe(true);

      rex.dispose();
    });
  });

  describe("Backend inspectProcessIdentity implementations (tmux, rex, herdr-core, FakeBackend)", () => {
    it("TmuxClient.inspectProcessIdentity returns local identity using readProcessInstanceId", async () => {
      const readId = vi.fn(async (pid: number) => `${pid}@555111`);
      const paneLine = ["%1", "$0", "dev", "@0", "main", "0", "1", "/repo", String(process.pid), "/dev/pts/4", "claude", "claude"].join(TMUX_FIELD_SEP);
      const client = createTmuxClient({
        execTmux: async (args) => {
          if (args[0] === "list-sessions") return { stdout: ["$0", "dev", "1", "1"].join(TMUX_FIELD_SEP) + "\n", stderr: "" };
          if (args[0] === "list-windows") return { stdout: ["@0", "$0", "0", "main", "1", "1"].join(TMUX_FIELD_SEP) + "\n", stderr: "" };
          if (args[0] === "list-panes") return { stdout: `${paneLine}\n`, stderr: "" };
          return { stdout: "", stderr: "" };
        },
        inspectProcess: async () => ({
          pane_id: "tmux:%1",
          shell_pid: 100,
          foreground_process_group_id: process.pid,
          tty: "/dev/pts/4",
          foreground_processes: [{ pid: process.pid, name: "claude" }],
        }),
        readProcessInstanceId: readId,
      });

      const identity = await client.request("pane.process_identity", { pane_id: "tmux:%1" });
      expect(identity).toEqual({
        type: "pane_process_identity",
        supported: true,
        remote: false,
        host: null,
        pid: process.pid,
        instanceId: `${process.pid}@555111`,
        tty: "/dev/pts/4",
      });
      expect(readId).toHaveBeenCalledTimes(1);
      expect(readId).toHaveBeenCalledWith(process.pid);
    });

    it("RexClient.inspectProcessIdentity never reads local /proc on remote panes and reports them unsupported, even if a token-like field appears", async () => {
      const readId = vi.fn(async (pid: number) => `${pid}@local-start`);
      const collisionPid = process.pid;
      let includeRemoteToken = false;

      const client = createRexClient({
        readProcessInstanceId: readId,
        execRex: async (args) => {
          const serverIdx = args.indexOf("-S");
          const host = serverIdx >= 0 ? args[serverIdx + 1] : null;
          const rest = args.filter((a, i) => a !== "--autostart=false" && a !== "-S" && i !== serverIdx + 1);
          if (rest[0] === "hosts") {
            return { stdout: JSON.stringify({ hosts: [{ label: "remote-box" }] }), stderr: "" };
          }
          if (rest[0] === "ls") {
            return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "main" }] }), stderr: "" };
          }
          if (rest[0] === "window" && rest[1] === "ls") {
            const blockId = host ? "block:b-remote" : "block:b-local";
            return {
              stdout: JSON.stringify({
                active_window_id: "window:w-1",
                windows: [
                  {
                    window_id: "window:w-1",
                    label: "win",
                    focused_block_id: blockId,
                    layers: [{ blocks: [{ block_id: blockId, label: "sh", creator_name: "com.superlogical.terminal" }] }],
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
                  child: { pid: collisionPid, name: "bash" },
                  tty: "/dev/pts/1",
                  foreground: {
                    pid: collisionPid,
                    name: "claude",
                    argv0: "claude",
                    cwd: "/work",
                    ...(host && includeRemoteToken ? { started_at: "boot9:888001" } : {}),
                  },
                }),
                stderr: "",
              };
            }
            if (method === "pwd") return { stdout: JSON.stringify({ pwd: "/work" }), stderr: "" };
            if (method === "title") return { stdout: JSON.stringify({ title: "claude" }), stderr: "" };
            if (method === "program_status") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          }
          return { stdout: "{}", stderr: "" };
        },
      });

      // 1. Remote pane WITHOUT start/instance token (current Rex 1.0.1 schema) -> supported: false, NEVER reads local /proc
      const remoteUnsupported = await client.inspectProcessIdentity("rex:remote-box/block:b-remote");
      expect(remoteUnsupported).toMatchObject({
        type: "pane_process_identity",
        supported: false,
        remote: true,
        host: "remote-box",
        pid: collisionPid,
        instanceId: null,
        tty: "/dev/pts/1",
      });
      expect(remoteUnsupported.reason).toMatch(/start-time|instance identity/i);
      expect(readId).not.toHaveBeenCalled();

      // 2. A field that merely looks like a start token is NOT parsed: remote identity stays unsupported until
      //    Rex ships a documented token and the capability is switched on together with its parsing.
      includeRemoteToken = true;
      const remoteWithTokenLikeField = await client.inspectProcessIdentity("rex:remote-box/block:b-remote");
      expect(remoteWithTokenLikeField).toMatchObject({ supported: false, remote: true, host: "remote-box", instanceId: null });
      expect(client.capabilities("rex:remote-box/block:b-remote").processIdentity.remote).toBe(false);
      expect(readId).not.toHaveBeenCalled();

      // 3. Local pane -> reads local process identity normally
      const localId = await client.inspectProcessIdentity("rex:block:b-local");
      expect(localId).toEqual({
        type: "pane_process_identity",
        supported: true,
        remote: false,
        host: null,
        pid: collisionPid,
        instanceId: `${collisionPid}@local-start`,
        tty: "/dev/pts/1",
      });
      expect(readId).toHaveBeenCalledTimes(1);
    });

    it("HerdrCoreClient.inspectProcessIdentity never reads local /proc or resolveTty on remote terminals (ignores terminal emulator identity & created_ms)", async () => {
      const dir = await mkdtemp(join(tmpdir(), "hc-proc-id-"));
      const socketPath = join(dir, "default.sock");
      const collisionPid = process.pid;
      let includeForegroundToken = false;

      const server = createServer((sock) => {
        let buf = "";
        sock.setEncoding("utf8");
        sock.on("error", () => {});
        sock.on("data", (chunk: string) => {
          buf += chunk;
          let nl = buf.indexOf("\n");
          while (nl !== -1) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            nl = buf.indexOf("\n");
            if (!line.trim()) continue;
            const req = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> };
            if (req.method === "hello") {
              sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { generation: 1, version: "0.1.23" } }) + "\n");
            } else if (req.method === "terminal.get") {
              const addr = String(req.params?.terminal ?? "");
              const isRemote = addr.includes("/");
              sock.write(JSON.stringify({
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  address: addr,
                  pid: collisionPid,
                  cwd: isRemote ? "/remote" : "/local",
                  state: "live",
                  identity: "ghostty 1.3.2-dev",
                  created_ms: 1796212844279,
                  foreground: {
                    pid: collisionPid,
                    name: "claude",
                    argv: ["claude"],
                    cwd: isRemote ? "/remote" : "/local",
                    ...(isRemote && includeForegroundToken ? { instance_id: "hc-remote-tok-7" } : {}),
                  },
                },
              }) + "\n");
            }
          }
        });
      });
      await new Promise<void>((resolve) => server.listen(socketPath, resolve));
      cleanups.push(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(dir, { recursive: true, force: true });
      });

      const resolveTty = vi.fn(async () => "/dev/pts/42");
      const readId = vi.fn(async (pid: number) => `${pid}@local-hc`);
      const client = createHerdrCoreClient({
        socketPath,
        resolveTty,
        readProcessInstanceId: readId,
        home: dir,
        env: {},
      });
      // The RPC connection is persistent (#50): drop it before the server closes, or server.close() never resolves.
      cleanups.push(() => client.dispose());

      // 1. Remote terminal without foreground token -> supported: false, NEVER reads local /proc or resolveTty
      const remoteUnsupported = await client.inspectProcessIdentity("hc:m/t1");
      expect(remoteUnsupported).toMatchObject({
        type: "pane_process_identity",
        supported: false,
        remote: true,
        host: "m",
        pid: collisionPid,
        instanceId: null,
        tty: null,
      });
      expect(readId).not.toHaveBeenCalled();
      expect(resolveTty).not.toHaveBeenCalled();

      // 2. An undocumented foreground `instance_id` is NOT parsed: remote identity stays unsupported.
      includeForegroundToken = true;
      const remoteWithTokenLikeField = await client.inspectProcessIdentity("hc:m/t1");
      expect(remoteWithTokenLikeField).toMatchObject({ supported: false, remote: true, host: "m", instanceId: null, tty: null });
      expect(client.capabilities("hc:m/t1").processIdentity.remote).toBe(false);
      expect(readId).not.toHaveBeenCalled();
      expect(resolveTty).not.toHaveBeenCalled();

      // 3. Local terminal -> reads local tty and local processInstanceId
      const localId = await client.inspectProcessIdentity("hc:t1");
      expect(localId).toEqual({
        type: "pane_process_identity",
        supported: true,
        remote: false,
        host: null,
        pid: collisionPid,
        instanceId: `${collisionPid}@local-hc`,
        tty: "/dev/pts/42",
      });
      expect(readId).toHaveBeenCalledTimes(1);
      expect(resolveTty).toHaveBeenCalledTimes(1);
    });

    it("FakeBackend + SocketBackendClient round-trip pane.process_identity and configurable capabilities", async () => {
      const fake = await FakeBackend.create();
      cleanups.push(() => fake.close());

      fake.replyProcessIdentity((paneId) => ({
        type: "pane_process_identity",
        supported: true,
        remote: paneId.includes("/"),
        host: paneId.includes("/") ? "remote-h" : null,
        pid: process.pid,
        instanceId: paneId.includes("/") ? `remote:remote-h:${process.pid}@tok` : `${process.pid}@local`,
        tty: "/dev/pts/3",
      }));

      const client = new SocketBackendClient(fake.socketPath, { capabilities: REMOTE_CAPABLE });
      expect(client.capabilities("hc:remote-h/t1")).toEqual(REMOTE_CAPABLE);
      const res = await client.inspectProcessIdentity("hc:remote-h/t1");
      expect(res).toEqual({
        type: "pane_process_identity",
        supported: true,
        remote: true,
        host: "remote-h",
        pid: process.pid,
        instanceId: `remote:remote-h:${process.pid}@tok`,
        tty: "/dev/pts/3",
      });
    });
  });

  describe("Remote PID collision (pid === process.pid)", () => {
    it("CompositePaneBackend never collapses a remote pane with a local pane sharing process.pid + same tty, and never reads local /proc for the remote pane", async () => {
      const collisionPid = process.pid;
      const localReadId = vi.fn(async (pid: number) => `${pid}@local-boot`);
      const remoteReadId = vi.fn(async (pid: number) => `${pid}@must-not-be-called`);

      const paneLine = ["%1", "$0", "dev", "@0", "main", "0", "1", "/local", String(collisionPid), "/dev/pts/1", "claude", "claude"].join(TMUX_FIELD_SEP);
      const tmux = createTmuxClient({
        execTmux: async (args) => {
          if (args[0] === "list-sessions") return { stdout: ["$0", "dev", "1", "1"].join(TMUX_FIELD_SEP) + "\n", stderr: "" };
          if (args[0] === "list-windows") return { stdout: ["@0", "$0", "0", "main", "1", "1"].join(TMUX_FIELD_SEP) + "\n", stderr: "" };
          if (args[0] === "list-panes") return { stdout: `${paneLine}\n`, stderr: "" };
          return { stdout: "", stderr: "" };
        },
        inspectProcess: async () => ({
          pane_id: "tmux:%1",
          shell_pid: collisionPid,
          foreground_process_group_id: collisionPid,
          tty: "/dev/pts/1",
          foreground_processes: [{ pid: collisionPid, name: "claude" }],
        }),
        readProcessInstanceId: localReadId,
      });

      const rex = createRexClient({
        readProcessInstanceId: remoteReadId,
        execRex: async (args) => {
          const serverIdx = args.indexOf("-S");
          const host = serverIdx >= 0 ? args[serverIdx + 1] : null;
          const rest = args.filter((a, i) => a !== "--autostart=false" && a !== "-S" && i !== serverIdx + 1);
          if (rest[0] === "hosts") return { stdout: JSON.stringify({ hosts: [{ label: "remote-box" }] }), stderr: "" };
          if (rest[0] === "ls") {
            return {
              stdout: JSON.stringify({ sessions: host ? [{ session_id: "session:rs1", label: "r" }] : [] }),
              stderr: "",
            };
          }
          if (rest[0] === "window" && rest[1] === "ls") {
            return {
              stdout: JSON.stringify({
                active_window_id: "window:rw1",
                windows: [
                  {
                    window_id: "window:rw1",
                    label: "w",
                    focused_block_id: "block:rb1",
                    layers: [{ blocks: [{ block_id: "block:rb1", label: "claude", creator_name: "com.superlogical.terminal" }] }],
                  },
                ],
              }),
              stderr: "",
            };
          }
          if (rest[0] === "block" && rest[1] === "call") {
            const method = rest[rest.indexOf("-b") + 2];
            // Remote pane has the EXACT same PID (process.pid) and even the same tty string "/dev/pts/1"!
            if (method === "process") {
              return {
                stdout: JSON.stringify({
                  child: { pid: collisionPid, name: "bash" },
                  tty: "/dev/pts/1",
                  foreground: { pid: collisionPid, name: "claude", argv0: "claude", cwd: "/remote" },
                }),
                stderr: "",
              };
            }
            if (method === "pwd") return { stdout: JSON.stringify({ pwd: "/remote" }), stderr: "" };
            if (method === "title") return { stdout: JSON.stringify({ title: "claude" }), stderr: "" };
            if (method === "program_status") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          }
          return { stdout: "{}", stderr: "" };
        },
      });

      const composite = createCompositeBackend({ mode: "auto", rex, tmux });
      const listed = (await composite.request("pane.list")) as { panes: Array<{ pane_id: string }> };

      // Both panes MUST survive deduplication!
      expect(listed.panes.map((p) => p.pane_id)).toEqual(["rex:remote-box/block:rb1", "tmux:%1"]);
      // Remote backend MUST NEVER have called local processInstanceId!
      expect(remoteReadId).not.toHaveBeenCalled();
      // Dedup probes are cached: pid + tty + host already separate the panes, so no start time is read at all.
      expect(localReadId).not.toHaveBeenCalled();
    });

    it("restart.ts and mux.agent.restart refuse local kill and never touch local /proc when pane.process_identity reports remote: true even for non-prefixed pane IDs colliding with process.pid", async () => {
      const collisionPid = process.pid;
      const killSpy = vi.spyOn(process, "kill");
      const signalSpy = vi.fn();
      const inspectSpy = vi.fn(async ({ pid }: { pid: number }) => ({ pid, instanceId: "must-not-call" }));
      const adapter = { ...realPiAdapter, inspectInput: inspectSpy };

      // 1. restartAgent with a non-prefixed pane ID ("custom:p1") where `remoteHostOf` is null,
      //    but `pane.process_identity` reports `remote: true, host: "remote-box", pid: process.pid`.
      const agent = makeAgent({
        terminal_id: "custom:t1",
        pane_id: "custom:p1",
        agent: "pi",
        agent_session: { source: "custom:pi", agent: "pi", kind: "path", value: "/s/remote.jsonl" },
      });
      await expect(
        restartAgent(
          {
            signal: signalSpy,
            request: mockBackendRequest(async (method) => {
              if (method === "agent.list") return { type: "agent_list", agents: [agent] };
              if (method === "pane.process_info") {
                return {
                  type: "pane_process_info",
                  process_info: {
                    pane_id: "custom:p1",
                    foreground_process_group_id: collisionPid,
                    foreground_processes: [{ pid: collisionPid, name: "node", argv0: "pi" }],
                  },
                };
              }
              if (method === "pane.process_identity") {
                return {
                  type: "pane_process_identity",
                  supported: true,
                  remote: true,
                  host: "remote-box",
                  pid: collisionPid,
                  instanceId: `remote:remote-box:${collisionPid}@tok1`,
                  tty: "/dev/pts/1",
                };
              }
              throw new Error(`unexpected ${method}`);
            }),
          },
          adapter,
          { terminalId: "custom:t1", paneId: "custom:p1" },
        ),
      ).rejects.toThrow(RestartError);

      expect(signalSpy).not.toHaveBeenCalled();
      expect(killSpy).not.toHaveBeenCalled();
      expect(inspectSpy).not.toHaveBeenCalled();

      // 2. mux.agent.restart RPC also blocks non-prefixed remote pane via `pane.process_identity` before invoking restart
      const fake = await FakeBackend.create();
      cleanups.push(() => fake.close());
      fake.reply("agent.list", { type: "agent_list", agents: [agent] });
      fake.reply("pane.list", { type: "pane_list", panes: [] });
      fake.replyProcessIdentity({
        type: "pane_process_identity",
        supported: false,
        remote: true,
        host: "remote-box",
        pid: collisionPid,
        instanceId: null,
        tty: null,
        reason: "Remote host unsupported",
      });

      const restartSpy = vi.fn(async () => ({ pid: collisionPid }));
      type Handler = (input: unknown, ctx: unknown) => Promise<unknown>;
      const handlers = new Map<string, Handler>();
      registerSocketRpcs(
        { handle: ((contract: { name: string }, handler: Handler) => { handlers.set(contract.name, handler); }) as never },
        {
          socketPath: fake.socketPath,
          readSettings: async () => ({ piEnabled: true }),
          connect: async () => ({ version: "1.0.0" }),
          harnesses: [adapter],
          restart: restartSpy,
          companionStatus: async () => ({ state: "current" }),
        },
      );
      const paseo = {
        agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }) },
      };

      await expect(
        handlers.get(muxAgentRestartRpc.name)!({ terminalId: "custom:t1", paneId: "custom:p1" }, { paseo }),
      ).rejects.toThrow(RestartError);
      expect(restartSpy).not.toHaveBeenCalled();
      expect(killSpy).not.toHaveBeenCalled();
    });
  });

  describe("MuxHarnessSession.validateAgent: supported vs unsupported remote identity", () => {
    it("lifts #26 blanket remote freeze when remote identity is supported, never touches local /proc even on process.pid collision, and freezes if remote instanceId changes", async () => {
      const collisionPid = process.pid;
      const agent = makeAgent({
        terminal_id: "hc:m/t1",
        pane_id: "hc:m/t1",
        agent: "claude",
      });
      const inspectSpy = vi.spyOn(claudeAdapter, "inspectInput");
      let remoteInstanceId = `remote:m:${collisionPid}@start-1`;

      const events: ProviderEvent[] = [];
      const session = new MuxHarnessSession("sess-remote-supported", bindingOf(agent, claudeAdapter), {
        adapter: claudeAdapter,
        capabilities: () => REMOTE_CAPABLE,
        listAgents: async () => [agent],
        request: mockBackendRequest(async (method) => {
          if (method === "pane.process_info") {
            return {
              type: "pane_process_info",
              process_info: {
                pane_id: "hc:m/t1",
                foreground_process_group_id: collisionPid,
                tty: "/dev/pts/8",
                foreground_processes: [{ pid: collisionPid, name: "claude" }],
              },
            };
          }
          if (method === "pane.process_identity") {
            return {
              type: "pane_process_identity",
              supported: true,
              remote: true,
              host: "m",
              pid: collisionPid,
              instanceId: remoteInstanceId,
              tty: "/dev/pts/8",
            } satisfies PaneProcessIdentityResult;
          }
          return { type: "ok" };
        }),
        subscribe: async () => emptySubscription(),
        emit: (ev) => events.push(ev),
      });
      cleanups.push(() => session.close());

      // 1. Initial validation succeeds using remote host-scoped instanceId without touching local /proc
      const validated = await session.validateAgent();
      expect(validated?.terminal_id).toBe("hc:m/t1");
      expect(session.state.outcome).toBe("active");
      expect(session.state.binding.occupant).toEqual({
        pid: collisionPid,
        tty: "/dev/pts/8",
        instanceId: `remote:m:${collisionPid}@start-1`,
      });
      expect(inspectSpy).not.toHaveBeenCalled();

      // 2. Re-validation with same remote instanceId stays active
      expect(await session.validateAgent()).not.toBeNull();
      expect(session.state.outcome).toBe("active");
      expect(inspectSpy).not.toHaveBeenCalled();

      // 3. Remote PID reused (same pid === process.pid, different remote instanceId) -> freezes as replaced!
      remoteInstanceId = `remote:m:${collisionPid}@start-2`;
      const afterReuse = await session.validateAgent();
      expect(afterReuse).toBeNull();
      expect(session.state.outcome).toBe("readonly");
      expect(inspectSpy).not.toHaveBeenCalled();
      const freezeNotice = events.find(
        (e): e is Extract<ProviderEvent, { type: "session.notice" }> =>
          e.type === "session.notice" && e.notice.id === "history-or-agent-unavailable",
      );
      expect(freezeNotice?.notice.title).toBe("The bound agent was replaced");
    });

    it("keeps #26 fail-closed remote freeze when backend reports supported: false (both via capabilities and via pane.process_identity)", async () => {
      const collisionPid = process.pid;
      const agent = makeAgent({
        terminal_id: "rex:remote-box/block:b-1",
        pane_id: "rex:remote-box/block:b-1",
        agent: "claude",
      });

      for (const caps of [LOCAL_ONLY_CAPABLE, REMOTE_CAPABLE]) {
        const inspectSpy = vi.spyOn(claudeAdapter, "inspectInput");
        const events: ProviderEvent[] = [];
        const session = new MuxHarnessSession("sess-remote-unsupported", bindingOf(agent, claudeAdapter), {
          adapter: claudeAdapter,
          capabilities: () => caps,
          listAgents: async () => [agent],
          request: mockBackendRequest(async (method) => {
            if (method === "pane.process_info") {
              return {
                type: "pane_process_info",
                process_info: {
                  pane_id: agent.pane_id,
                  foreground_process_group_id: collisionPid,
                  tty: "/dev/pts/1",
                  foreground_processes: [{ pid: collisionPid, name: "claude" }],
                },
              };
            }
            if (method === "pane.process_identity") {
              return {
                type: "pane_process_identity",
                supported: false,
                remote: true,
                host: "remote-box",
                pid: collisionPid,
                instanceId: null,
                tty: "/dev/pts/1",
                reason: "Remote backend does not expose process start-time identity",
              } satisfies PaneProcessIdentityResult;
            }
            return { type: "ok" };
          }),
          subscribe: async () => emptySubscription(),
          emit: (ev) => events.push(ev),
        });
        cleanups.push(() => session.close());

        const validated = await session.validateAgent();
        expect(validated).toBeNull();
        expect(session.state.outcome).toBe("readonly");
        expect(session.state.binding.occupant).toBeUndefined();
        expect(inspectSpy).not.toHaveBeenCalled();

        const freezeNotice = events.find(
          (e): e is Extract<ProviderEvent, { type: "session.notice" }> =>
            e.type === "session.notice" && e.notice.id === "history-or-agent-unavailable",
        );
        expect(freezeNotice?.notice.title).toBe("Remote pane cannot be validated locally");
        expect(freezeNotice?.notice.description).toContain("remote-box");
      }
    });

    it("preserves local-only Pi companion requirements on remote panes (degraded remote fallback gated by guardedWrite capability, not pane prefix)", async () => {
      const collisionPid = process.pid;
      const fallbackAgent = makeAgent({
        terminal_id: "hc:m/t1",
        pane_id: "hc:m/t1",
        agent: "pi",
        agent_session: { source: "hc:pi", agent: "pi", kind: "path", value: "/s/pi.jsonl" },
      });

      // 1. Remote backend-fallback Pi pane with supported remote identity + guardedWrite -> degraded backend mode with host-scoped remote token
      const events1: ProviderEvent[] = [];
      let token = "tok-a";
      const fallbackSession = new MuxHarnessSession("sess-pi-remote-fallback", bindingOf(fallbackAgent, realPiAdapter), {
        adapter: realPiAdapter,
        capabilities: () => REMOTE_CAPABLE,
        listAgents: async () => [fallbackAgent],
        request: mockBackendRequest(async (method) => {
          if (method === "pane.process_info") {
            return {
              type: "pane_process_info",
              process_info: {
                pane_id: "hc:m/t1",
                foreground_process_group_id: collisionPid,
                tty: null,
                foreground_processes: [{ pid: collisionPid, name: "node", argv0: "pi" }],
              },
            };
          }
          if (method === "pane.process_identity") {
            return {
              type: "pane_process_identity",
              supported: true,
              remote: true,
              host: "m",
              pid: collisionPid,
              instanceId: `remote:m:${collisionPid}@${token}`,
              tty: null,
            } satisfies PaneProcessIdentityResult;
          }
          return { type: "ok" };
        }),
        subscribe: async () => emptySubscription(),
        emit: (ev) => events1.push(ev),
      });
      cleanups.push(() => fallbackSession.close());

      const ok = await fallbackSession.validateAgent();
      expect(ok?.terminal_id).toBe("hc:m/t1");
      expect(fallbackSession.state.outcome).toBe("active");
      expect(fallbackSession.state.binding.occupant?.instanceId).toBe(`backend:remote:m:${collisionPid}@tok-a`);
      expect(events1.some((e) => e.type === "session.notice" && e.notice.id === "degraded-input")).toBe(true);

      // Remote token change still freezes the remote Pi session
      token = "tok-b";
      expect(await fallbackSession.validateAgent()).toBeNull();
      expect(fallbackSession.state.outcome).toBe("readonly");

      // 2. Non-fallback remote Pi pane (`guardedWrite: "none"`, even on an `hc:` pane) -> rejected, never opens local companion socket for process.pid
      const nonFallbackAgent = makeAgent({
        terminal_id: "hc:m/t2",
        pane_id: "hc:m/t2",
        agent: "pi",
        agent_session: { source: "hc:pi", agent: "pi", kind: "path", value: "/s/pi.jsonl" },
      });
      const events2: ProviderEvent[] = [];
      const nonFallbackSession = new MuxHarnessSession("sess-pi-remote-nonfallback", bindingOf(nonFallbackAgent, realPiAdapter), {
        adapter: realPiAdapter,
        capabilities: () => ({ ...REMOTE_CAPABLE, guardedWrite: "none" }),
        listAgents: async () => [nonFallbackAgent],
        request: mockBackendRequest(async (method) => {
          if (method === "pane.process_info") {
            return {
              type: "pane_process_info",
              process_info: {
                pane_id: "hc:m/t2",
                foreground_process_group_id: collisionPid,
                tty: null,
                foreground_processes: [{ pid: collisionPid, name: "node", argv0: "pi" }],
              },
            };
          }
          if (method === "pane.process_identity") {
            return {
              type: "pane_process_identity",
              supported: true,
              remote: true,
              host: "remote-box",
              pid: collisionPid,
              instanceId: `remote:remote-box:${collisionPid}@tok-a`,
              tty: null,
            } satisfies PaneProcessIdentityResult;
          }
          return { type: "ok" };
        }),
        subscribe: async () => emptySubscription(),
        emit: (ev) => events2.push(ev),
      });
      cleanups.push(() => nonFallbackSession.close());

      await expect(nonFallbackSession.validateAgent()).rejects.toThrow(/local input companion/i);
      expect(nonFallbackSession.state.binding.occupant).toBeUndefined();
    });

    it("FakeAdapter remote validation tracks backend-supplied remote instanceId end-to-end through session.open", async () => {
      const store = new FakeTranscript();
      store.set([{ id: "u1", kind: "user", text: "hello" }]);
      const adapter = makeFakeAdapter(store);
      const agent = makeAgent({
        terminal_id: "hc:m/t1",
        pane_id: "hc:m/t1",
        agent: "fake",
        agent_session: { source: "hc:fake", agent: "fake", kind: "id", value: "fake-session-1" },
      });
      const config: ProviderSessionConfig = { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true };
      const session = new MuxHarnessSession("sess-fake-remote", bindingOf(agent, adapter), {
        adapter,
        capabilities: () => REMOTE_CAPABLE,
        listAgents: async () => [agent],
        request: mockBackendRequest(async (method) => {
          if (method === "pane.process_info") {
            return {
              type: "pane_process_info",
              process_info: {
                pane_id: "hc:m/t1",
                foreground_process_group_id: process.pid,
                tty: "/dev/pts/3",
                foreground_processes: [{ pid: process.pid, name: "fake" }],
              },
            };
          }
          if (method === "pane.process_identity") {
            return {
              type: "pane_process_identity",
              supported: true,
              remote: true,
              host: "m",
              pid: process.pid,
              instanceId: `remote:m:${process.pid}@boot1`,
              tty: "/dev/pts/3",
            } satisfies PaneProcessIdentityResult;
          }
          return { type: "ok" };
        }),
        subscribe: async () => emptySubscription(),
        emit: () => {},
      });
      cleanups.push(() => session.close());

      await session.open(config, "skip");
      expect(session.state.outcome).toBe("active");
      expect(session.state.binding.occupant).toEqual({
        pid: process.pid,
        tty: "/dev/pts/3",
        instanceId: `remote:m:${process.pid}@boot1`,
      });
    });
  });
});
