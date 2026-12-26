import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BackendError, DEFINITE_PRE_WRITE_ERRORS } from "../server/backend/types.js";
import {
  AgentInfoResultSchema,
  AgentListResultSchema,
  AgentPromptedResultSchema,
  GuardedSendKeysResultSchema,
  IntegrationListResultSchema,
  PaneListResultSchema,
  PaneReadResultSchema,
  PingResultSchema,
  TabCreatedResultSchema,
  TabListResultSchema,
  WorkspaceCreatedResultSchema,
  WorkspaceListResultSchema,
} from "../server/backend/protocol.js";
import { hashGuardedScreen } from "../server/backend/guarded-write.js";
import { createTmuxClient, TMUX_FIELD_SEP } from "../server/tmux/client.js";
import { createRawTmuxExec, createTmuxExec, safeRawListPanes } from "../server/tmux/exec.js";
import { deleteTmuxBuffer, TMUX_BUFFER_CLEANUP_TIMEOUT_MS } from "../server/tmux/pane-io.js";
import { TmuxPaneProcesses } from "../server/tmux/pane-process.js";
import { TmuxSnapshotStore } from "../server/tmux/snapshot.js";
import { TmuxStateTracker } from "../server/tmux/detect.js";
import { getDefaultAgentProbes } from "../server/backend/agent-probes.js";
import { launchAgent } from "../server/launch.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import {
  clearTmuxSessionHook,
  listTmuxHookIntegrations,
  readTmuxSessionHook,
  writeTmuxSessionHook,
} from "../server/tmux/hooks.js";
import { main as runInstallHooks } from "../scripts/install-tmux-hooks.mjs";

const SEP = TMUX_FIELD_SEP;
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tmux-client-test-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("TmuxClient (mocked tmux runner)", () => {
  it("distinguishes tmux installed with sessions, installed without running server, and binary missing", async () => {
    const running = createTmuxClient({
      execTmux: async (args) => {
        if (args[0] === "-V") return { stdout: "tmux 3.4\n", stderr: "" };
        if (args[0] === "list-sessions") return { stdout: `$0${SEP}work${SEP}1${SEP}2\n`, stderr: "" };
        return { stdout: "", stderr: "" };
      },
    });
    const ping = PingResultSchema.parse(await running.ping());
    expect(ping.version).toBe("3.4");
    expect(await running.tmuxStatus()).toEqual({ installed: true, running: true, version: "3.4", sessions: 1 });

    const noServer = createTmuxClient({
      execTmux: async (args) => {
        if (args[0] === "-V") return { stdout: "tmux 3.4\n", stderr: "" };
        throw Object.assign(new Error("no server running on /tmp/tmux-1000/default"), {
          stderr: "no server running on /tmp/tmux-1000/default",
        });
      },
    });
    expect(await noServer.tmuxStatus()).toMatchObject({ installed: true, running: false, version: "3.4", sessions: 0 });
    expect((await noServer.listPanes()).panes).toEqual([]);
    expect((await noServer.agentList()).agents).toEqual([]);

    const missing = createTmuxClient({
      execTmux: async () => {
        throw Object.assign(new Error("spawn tmux ENOENT"), { code: "ENOENT" });
      },
    });
    expect(await missing.tmuxStatus()).toMatchObject({ installed: false, running: false });
    await expect(missing.ping()).rejects.toMatchObject({ code: "tmux_not_installed" });
  });

  it("lists workspaces, tabs, panes, agents, and binds hook sessions", async () => {
    const stateDir = join(dir, "tmux-sessions");
    await writeTmuxSessionHook(
      { paneId: "%3", agent: "claude", kind: "id", value: "12345678-1234-1234-1234-1234567890ab" },
      { stateDir },
    );

    const client = createTmuxClient({
      hookStore: { stateDir, home: dir, env: {} },
      execTmux: async (args) => {
        if (args[0] === "list-sessions") return { stdout: `$0${SEP}dev${SEP}1${SEP}1\n`, stderr: "" };
        if (args[0] === "list-windows") return { stdout: `@0${SEP}$0${SEP}0${SEP}main${SEP}1${SEP}2\n`, stderr: "" };
        if (args[0] === "list-panes") {
          return {
            stdout: [
              [`%3`, `$0`, `dev`, `@0`, `main`, `0`, `1`, `/repo`, `100`, `/dev/pts/1`, `claude`, `reviewer`].join(SEP),
              [`%4`, `$0`, `dev`, `@0`, `main`, `1`, `0`, `/repo`, `200`, `/dev/pts/2`, `zsh`, `shell`].join(SEP),
            ].join("\n") + "\n",
            stderr: "",
          };
        }
        if (args[0] === "capture-pane") return { stdout: "Ready\n? for shortcuts\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) =>
        seed.paneId === "tmux:%3"
          ? {
              pane_id: seed.paneId,
              shell_pid: 100,
              foreground_process_group_id: 101,
              tty: seed.paneTty,
              foreground_processes: [{ pid: 101, name: "claude", argv0: "claude", argv: ["claude"], cmdline: "claude", cwd: "/repo" }],
            }
          : {
              pane_id: seed.paneId,
              shell_pid: 200,
              foreground_process_group_id: 200,
              tty: seed.paneTty,
              foreground_processes: [{ pid: 200, name: "zsh", argv0: "-zsh", argv: ["-zsh"], cmdline: "-zsh", cwd: "/repo" }],
            },
    });

    const workspaces = WorkspaceListResultSchema.parse(await client.request("workspace.list"));
    expect(workspaces.workspaces).toHaveLength(1);
    expect(workspaces.workspaces[0]).toMatchObject({ workspace_id: "tmux:ws:$0", label: "dev", agent_status: "idle" });

    const tabs = TabListResultSchema.parse(await client.request("tab.list"));
    expect(tabs.tabs[0]).toMatchObject({ tab_id: "tmux:tab:@0", workspace_id: "tmux:ws:$0", label: "main" });

    const panes = PaneListResultSchema.parse(await client.request("pane.list"));
    expect(panes.panes).toHaveLength(2);

    const agents = AgentListResultSchema.parse(await client.request("agent.list"));
    expect(agents.agents).toHaveLength(1);
    expect(agents.agents[0]).toMatchObject({
      pane_id: "tmux:%3",
      terminal_id: "tmux:%3",
      agent: "claude",
      name: "reviewer",
      agent_status: "idle",
      interactive_ready: true,
      agent_session: {
        source: "tmux:claude",
        agent: "claude",
        kind: "id",
        value: "12345678-1234-1234-1234-1234567890ab",
      },
    });
  });

  it("enforces agent.prompt safety: accepts idle agent, refuses blocked dialog, refuses shell foreground", async () => {
    const sent: string[][] = [];
    let screen = "Ready\n? for shortcuts\n";
    let isAgent = true;

    const client = createTmuxClient({
      promptEnterDelayMs: 0,
      hookStore: { stateDir: join(dir, "empty"), home: dir, env: {} },
      execTmux: async (args) => {
        if (args[0] === "list-panes") {
          return {
            stdout: [`%5`, `$0`, `dev`, `@0`, `main`, `0`, `1`, `/repo`, `100`, `/dev/pts/1`, `claude`, `worker`].join(SEP) + "\n",
            stderr: "",
          };
        }
        if (args[0] === "capture-pane") return { stdout: screen, stderr: "" };
        if (args[0] === "send-keys" || args[0] === "set-buffer" || args[0] === "paste-buffer") {
          sent.push([...args]);
          return { stdout: "", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => ({
        pane_id: seed.paneId,
        shell_pid: 100,
        foreground_process_group_id: isAgent ? 105 : 100,
        tty: seed.paneTty,
        foreground_processes: [
          isAgent
            ? { pid: 105, name: "claude", argv0: "claude", argv: ["claude"], cmdline: "claude", cwd: "/repo" }
            : { pid: 100, name: "zsh", argv0: "-zsh", argv: ["-zsh"], cmdline: "-zsh", cwd: "/repo" },
        ],
      }),
    });

    // 1. Idle agent -> sends literal text then Enter
    const prompted = AgentPromptedResultSchema.parse(
      await client.request("agent.prompt", { target: "tmux:%5", text: "Fix tests" }),
    );
    expect(prompted.agent.agent_status).toBe("working");
    expect(sent).toEqual([
      ["send-keys", "-l", "-t", "%5", "--", "Fix tests"],
      ["send-keys", "-t", "%5", "Enter"],
    ]);

    // 1b. Multi-line prompt -> one bracketed paste (no embedded Enter keystrokes), then a single Enter
    sent.length = 0;
    await client.request("agent.prompt", { target: "tmux:%5", text: "Fix tests\nthen run lint" });
    expect(sent.filter((args) => args[0] !== "set-buffer")).toEqual([
      ["paste-buffer", "-p", "-d", "-b", expect.stringMatching(/^p4h-/), "-t", "%5"],
      ["send-keys", "-t", "%5", "Enter"],
    ]);
    expect(sent.find((args) => args[0] === "set-buffer")?.at(-1)).toBe("Fix tests\nthen run lint");

    // 1c. Prompt containing Tab (\t) -> bracketed paste (never triggers raw Tab completion/mode switch via send-keys -l)
    sent.length = 0;
    await client.request("agent.prompt", { target: "tmux:%5", text: "col1\tcol2" });
    expect(sent.filter((args) => args[0] !== "set-buffer")).toEqual([
      ["paste-buffer", "-p", "-d", "-b", expect.stringMatching(/^p4h-/), "-t", "%5"],
      ["send-keys", "-t", "%5", "Enter"],
    ]);
    expect(sent.find((args) => args[0] === "set-buffer")?.at(-1)).toBe("col1\tcol2");

    // `bracketed` -> one paste even for plain single-line text
    sent.length = 0;
    await client.request("agent.prompt", { target: "tmux:%5", text: "Fix tests", bracketed: true });
    expect(sent.map((args) => args[0])).toEqual(["set-buffer", "paste-buffer", "send-keys"]);

    // 1d. Prompt containing non-whitespace C0/DEL control chars -> rejected before writing anything
    sent.length = 0;
    for (const badText of ["abort\x03now", "esc\x1b[31m", "nul\x00byte", "del\x7f"]) {
      await expect(client.request("agent.prompt", { target: "tmux:%5", text: badText })).rejects.toMatchObject({
        code: "invalid_params",
      });
    }
    expect(sent).toEqual([]);

    // 2. Working agent with allowWorking: true -> delivers steering text + Enter
    sent.length = 0;
    screen = "Thinking...\nWorking on tests\n";
    const steered = AgentPromptedResultSchema.parse(
      await client.request("agent.prompt", { target: "tmux:%5", text: "Also check edge cases", allowWorking: true }),
    );
    expect(steered.agent.agent_status).toBe("working");
    expect(sent).toEqual([
      ["send-keys", "-l", "-t", "%5", "--", "Also check edge cases"],
      ["send-keys", "-t", "%5", "Enter"],
    ]);

    // 3. Blocked agent -> refuses with agent_blocked even with allowWorking: true, sends nothing
    sent.length = 0;
    screen = "Bash: rm -rf /tmp/x\nDo you want to proceed?\n1. Yes\n2. No\nEsc to cancel\n";
    await expect(
      client.request("agent.prompt", { target: "tmux:%5", text: "More work", allowWorking: true }),
    ).rejects.toMatchObject({
      code: "agent_blocked",
    });
    expect(sent).toEqual([]);

    // 4. Foreground dropped back to shell -> refuses with agent_not_found / agent_not_ready and sends nothing
    screen = "Ready\n";
    isAgent = false;
    await expect(client.request("agent.prompt", { target: "tmux:%5", text: "rm -rf /" })).rejects.toBeInstanceOf(BackendError);
    expect(sent).toEqual([]);
  });

  it("refuses agent.prompt when tmux's live pane_current_command is a shell, even if the process scan is stale (#154)", async () => {
    const sent: string[][] = [];
    const inspectCalls: Array<{ pane: string; fresh: boolean }> = [];
    let paneCommand = "claude";
    const client = createTmuxClient({
      promptEnterDelayMs: 0,
      hookStore: { stateDir: join(dir, "empty"), home: dir, env: {} },
      execTmux: async (args) => {
        if (args[0] === "list-panes") {
          return {
            stdout: [`%5`, `$0`, `dev`, `@0`, `main`, `0`, `1`, `/repo`, `100`, `/dev/pts/1`, paneCommand, `worker`].join(SEP) + "\n",
            stderr: "",
          };
        }
        if (args[0] === "capture-pane") return { stdout: "Ready\n? for shortcuts\n", stderr: "" };
        if (args[0] === "send-keys" || args[0] === "set-buffer" || args[0] === "paste-buffer") {
          sent.push([...args]);
          return { stdout: "", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
      // A process table scanned just before Claude exited: the shell's stale tpgid still names the dead agent.
      inspectProcess: async (seed, options) => {
        inspectCalls.push({ pane: seed.paneId, fresh: options?.fresh === true });
        return {
          pane_id: seed.paneId,
          shell_pid: 100,
          foreground_process_group_id: 105,
          tty: seed.paneTty,
          foreground_processes: [{ pid: 105, name: "claude", argv0: "claude", argv: ["claude"], cmdline: "claude", cwd: "/repo" }],
        };
      },
    });

    await client.request("agent.prompt", { target: "tmux:%5", text: "Fix tests" });
    expect(sent.map((args) => args.at(-1))).toEqual(["Fix tests", "Enter"]);
    // The pre-write occupant check asks for a fresh scan; the snapshot lookup before it does not.
    expect(inspectCalls.some((call) => call.fresh)).toBe(true);
    expect(inspectCalls.some((call) => !call.fresh)).toBe(true);

    sent.length = 0;
    paneCommand = "zsh";
    await expect(client.request("agent.prompt", { target: "tmux:%5", text: "rm -rf build" })).rejects.toMatchObject({
      code: "agent_not_ready",
    });
    expect(sent).toEqual([]);
  });

  it("inspects with a fresh scan for live pane.process_info and agent.start, and from the shared table for cached reads (#154)", async () => {
    const inspectCalls: boolean[] = [];
    const client = createTmuxClient({
      hookStore: { stateDir: join(dir, "empty"), home: dir, env: {} },
      execTmux: async (args) => {
        if (args[0] === "list-panes") {
          return {
            stdout: [`%5`, `$0`, `dev`, `@0`, `main`, `0`, `1`, `/repo`, `100`, `/dev/pts/1`, `zsh`, `worker`].join(SEP) + "\n",
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed, options) => {
        inspectCalls.push(options?.fresh === true);
        return {
          pane_id: seed.paneId,
          shell_pid: 100,
          foreground_process_group_id: 100,
          tty: seed.paneTty,
          foreground_processes: [{ pid: 100, name: "zsh", argv0: "-zsh", argv: ["-zsh"], cmdline: "-zsh", cwd: "/repo" }],
        };
      },
    });

    await client.request("pane.process_info", { pane_id: "tmux:%5" });
    expect(inspectCalls).toEqual([true]);

    inspectCalls.length = 0;
    await client.paneProcessInfo("tmux:%5", {}, true);
    expect(inspectCalls).toEqual([false]);

    inspectCalls.length = 0;
    await client.request("agent.start", { kind: "claude", pane_id: "tmux:%5" });
    expect(inspectCalls).toEqual([true]);
  });

  it("probes only the target pane for agent.get / agent.prompt / agent.rename, never the whole server (#145)", async () => {
    const sent: string[][] = [];
    const captured: string[] = [];
    const inspected: string[] = [];
    // Ten Claude panes; only %5 is the target.
    const paneIds = Array.from({ length: 10 }, (_, i) => `%${i + 1}`);
    const client = createTmuxClient({
      promptEnterDelayMs: 0,
      hookStore: { stateDir: join(dir, "empty"), home: dir, env: {} },
      execTmux: async (args) => {
        if (args[0] === "list-panes") {
          return {
            stdout: paneIds
              .map((id, i) => [id, `$0`, `dev`, `@0`, `main`, `${i}`, `0`, `/repo`, `${100 + i}`, `/dev/pts/${i}`, `claude`, i === 4 ? `worker` : `w${i}`].join(SEP))
              .join("\n") + "\n",
            stderr: "",
          };
        }
        if (args[0] === "capture-pane") {
          captured.push(args[args.indexOf("-t") + 1]!);
          return { stdout: "Ready\n? for shortcuts\n", stderr: "" };
        }
        if (args[0] === "send-keys" || args[0] === "set-buffer" || args[0] === "paste-buffer" || args[0] === "select-pane") {
          sent.push([...args]);
        }
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => {
        inspected.push(seed.paneId);
        const pid = 1000 + Number(seed.paneId.slice("tmux:%".length));
        return {
          pane_id: seed.paneId,
          shell_pid: seed.panePid,
          foreground_process_group_id: pid,
          tty: seed.paneTty,
          foreground_processes: [{ pid, name: "claude", argv0: "claude", argv: ["claude"], cmdline: "claude", cwd: "/repo" }],
        };
      },
    });
    const reset = () => {
      sent.length = 0;
      captured.length = 0;
      inspected.length = 0;
    };

    // agent.get by pane id and by name: one list-panes, then only the target pane is inspected and captured.
    for (const target of ["tmux:%5", "%5", "worker"]) {
      reset();
      const got = AgentInfoResultSchema.parse(await client.request("agent.get", { target }));
      expect(got.agent).toMatchObject({ pane_id: "tmux:%5", agent: "claude", name: "worker" });
      expect(new Set(inspected)).toEqual(new Set(["tmux:%5"]));
      expect(new Set(captured)).toEqual(new Set(["%5"]));
    }
    reset();
    await expect(client.request("agent.get", { target: "tmux:%99" })).rejects.toMatchObject({ code: "agent_not_found" });
    await expect(client.request("agent.get", { target: "nobody" })).rejects.toMatchObject({ code: "agent_not_found" });
    expect(captured).toEqual([]);

    // agent.prompt: same, and the live re-checks before writing stay on the target pane too.
    reset();
    await client.request("agent.prompt", { target: "tmux:%5", text: "Fix tests" });
    expect(new Set(inspected)).toEqual(new Set(["tmux:%5"]));
    expect(new Set(captured)).toEqual(new Set(["%5"]));
    expect(sent).toEqual([
      ["send-keys", "-l", "-t", "%5", "--", "Fix tests"],
      ["send-keys", "-t", "%5", "Enter"],
    ]);

    // expected_pid: a matching foreground process group writes; a different one is refused before anything is sent.
    reset();
    await client.request("agent.prompt", { target: "tmux:%5", text: "Go on", allowWorking: true, expected_pid: 1005 });
    expect(sent).toHaveLength(2);
    reset();
    await expect(
      client.request("agent.prompt", { target: "tmux:%5", text: "Go on", allowWorking: true, expected_pid: 4242 }),
    ).rejects.toMatchObject({ code: "process_changed", message: "The foreground process in the terminal changed" });
    expect(sent).toEqual([]);

    // agent.rename resolves the same way.
    reset();
    await client.request("agent.rename", { target: "tmux:%5", name: "builder" });
    expect(new Set(captured)).toEqual(new Set(["%5"]));
    expect(sent).toEqual([["select-pane", "-t", "%5", "-T", "builder"]]);
  });

  it("supports workspace/tab creation, startAgent with safe quoting, readPane, and send_keys mapping", async () => {
    const calls: string[][] = [];
    let hasSession = false;
    let newWindowOutput = [`$0`, `@1`, `%2`, `/repo`];
    let displayCwd = "/workspace";

    const client = createTmuxClient({
      hookStore: { stateDir: join(dir, "empty"), home: dir, env: {} },
      sleep: async () => undefined,
      execTmux: async (args) => {
        calls.push([...args]);
        if (args[0] === "list-sessions") {
          if (!hasSession) throw Object.assign(new Error("no server running"), { stderr: "no server running" });
          return { stdout: `$0${SEP}paseo${SEP}0${SEP}1\n`, stderr: "" };
        }
        if (args[0] === "new-session") {
          hasSession = true;
          return { stdout: [`$0`, `@0`, `%1`, `/repo`].join(SEP) + "\n", stderr: "" };
        }
        if (args[0] === "new-window") {
          return { stdout: newWindowOutput.join(SEP) + "\n", stderr: "" };
        }
        if (args[0] === "display-message") {
          return { stdout: `${displayCwd}\n`, stderr: "" };
        }
        if (args[0] === "list-panes") {
          return {
            stdout: [`%2`, `$0`, `paseo`, `@1`, `codex`, `0`, `1`, `/repo`, `300`, `/dev/pts/3`, `zsh`, `zsh`].join(SEP) + "\n",
            stderr: "",
          };
        }
        if (args[0] === "capture-pane") {
          return { stdout: "\u001b[33mLine 1\u001b[0m\nLine 2\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => ({
        pane_id: seed.paneId,
        shell_pid: 300,
        foreground_process_group_id: 300,
        tty: seed.paneTty,
        foreground_processes: [{ pid: 300, name: "zsh", argv0: "-zsh", argv: ["-zsh"], cmdline: "-zsh", cwd: "/repo" }],
      }),
    });

    // Auto-creates default `paseo` session when tab.create runs with no tmux server yet!
    const createdTab = TabCreatedResultSchema.parse(await client.request("tab.create", { cwd: "/repo" }));
    expect(createdTab.tab.workspace_id).toBe("tmux:ws:$0");
    expect(createdTab.root_pane.pane_id).toBe("tmux:%1");

    const createdWs = WorkspaceCreatedResultSchema.parse(
      await client.request("workspace.create", { cwd: "/repo", label: "my project" }),
    );
    expect(createdWs.workspace.workspace_id).toBe("tmux:ws:$0");

    // A tab without a cwd opens in its workspace's start directory, never in the caller's (daemon's) cwd, and
    // polls `pane_current_path` until the new shell has changed into that directory.
    newWindowOutput = [`$0`, `@2`, `%3`, `/daemon-cwd`, `/workspace`];
    displayCwd = "/workspace";
    const plainTab = TabCreatedResultSchema.parse(await client.request("tab.create", { workspace_id: "tmux:ws:$0" }));
    expect(calls.findLast((c) => c[0] === "new-window")).toEqual(
      expect.arrayContaining(["-t", "$0", "-c", "#{session_path}"]),
    );
    expect(plainTab.root_pane.cwd).toBe("/workspace");
    displayCwd = "/elsewhere";
    await client.request("tab.create", { workspace_id: "tmux:ws:$0", cwd: "/elsewhere" });
    const explicit = calls.findLast((c) => c[0] === "new-window")!;
    expect(explicit.slice(explicit.indexOf("-c"), explicit.indexOf("-c") + 2)).toEqual(["-c", "/elsewhere"]);

    // Start codex with args containing spaces/quotes -> safely single-quoted
    await client.request("agent.start", {
      name: "codex-1",
      kind: "codex",
      pane_id: "tmux:%2",
      args: ["resume", "sess'id"],
    });
    const launchCmdCall = calls.find((c) => c[0] === "send-keys" && c[1] === "-l");
    expect(launchCmdCall?.[5]).toBe("env 'PASEO_MUX_TMUX_PANE=%2' 'codex' '--no-daemon' 'resume' 'sess'\\''id'");

    // Read pane strips ANSI by default
    const read = PaneReadResultSchema.parse(
      await client.request("pane.read", { pane_id: "tmux:%2", source: "recent", lines: 20, strip_ansi: true }),
    );
    expect(read.read.text).toBe("Line 1\nLine 2\n");

    // Key translation
    await client.request("pane.send_keys", { pane_id: "tmux:%2", keys: ["esc", "ctrl+c", "shift+tab", "enter"] });
    expect(calls.at(-1)).toEqual(["send-keys", "-t", "%2", "--", "Escape", "C-c", "BTab", "Enter"]);
  });

  it("reads/writes/clears hook store and install-tmux-hooks supports dry-run, install, idempotency, and uninstall", async () => {
    const fakeHome = join(dir, "home");
    const stateDir = join(dir, "state");
    await mkdir(join(fakeHome, ".claude"), { recursive: true });
    await mkdir(join(fakeHome, ".codex"), { recursive: true });
    await mkdir(join(fakeHome, ".gemini", "config"), { recursive: true });
    await mkdir(join(fakeHome, ".pi", "agent"), { recursive: true });

    // Store read/write/clear
    await writeTmuxSessionHook({ paneId: "%9", agent: "agy", kind: "id", value: "conv-uuid-1" }, { stateDir });
    expect(await readTmuxSessionHook("%9", { stateDir })).toEqual({
      source: "tmux:agy",
      agent: "agy",
      kind: "id",
      value: "conv-uuid-1",
    });
    await clearTmuxSessionHook("%9", { stateDir });
    expect(await readTmuxSessionHook("%9", { stateDir })).toBeNull();

    // Dry run touches nothing
    expect(runInstallHooks(["--dry-run"], {}, fakeHome)).toBe(0);
    const beforeInstall = await listTmuxHookIntegrations({ home: fakeHome, env: {} });
    expect(beforeInstall.every((i) => i.state === "not_installed")).toBe(true);

    // Real install (in isolated temp fakeHome)
    expect(runInstallHooks([], {}, fakeHome)).toBe(0);
    const afterInstall = IntegrationListResultSchema.parse({
      type: "integration_list",
      integrations: await listTmuxHookIntegrations({ home: fakeHome, env: {} }),
    });
    expect(afterInstall.integrations.every((i) => i.state === "current")).toBe(true);

    // Verify HERDR_ENV=1 guard & TMUX_PANE guard in installed script
    const claudeScript = await readFile(join(fakeHome, ".claude", "hooks", "paseo-mux-tmux-session.sh"), "utf8");
    expect(claudeScript).toContain('HERDR_ENV:-}" != "1"');
    expect(claudeScript).toContain("TMUX_PANE");

    // Idempotent second install keeps single config entry
    expect(runInstallHooks([], {}, fakeHome)).toBe(0);
    const claudeSettings = JSON.parse(await readFile(join(fakeHome, ".claude", "settings.json"), "utf8"));
    expect(claudeSettings.hooks.SessionStart).toHaveLength(1);

    // Clean uninstall removes files and config entries
    expect(runInstallHooks(["--uninstall"], {}, fakeHome)).toBe(0);
    const afterUninstall = await listTmuxHookIntegrations({ home: fakeHome, env: {} });
    expect(afterUninstall.every((i) => i.state === "not_installed")).toBe(true);
    const claudeSettingsAfter = JSON.parse(await readFile(join(fakeHome, ".claude", "settings.json"), "utf8"));
    expect(claudeSettingsAfter.hooks?.SessionStart).toBeUndefined();
  });

  it("uses tab delimiter (never octal-escaped control chars like \\x1f) and preserves tabs inside pane_title", async () => {
    expect(TMUX_FIELD_SEP).toBe("\t");
    const observedFormats: string[] = [];
    const client = createTmuxClient({
      execTmux: async (args) => {
        const fmtIdx = args.indexOf("-F");
        if (fmtIdx >= 0 && args[fmtIdx + 1]) observedFormats.push(args[fmtIdx + 1]!);
        if (args[0] === "-V") return { stdout: "tmux 3.5a\n", stderr: "" };
        if (args[0] === "list-sessions") return { stdout: [`$0`, "0", "1", "1"].join(TMUX_FIELD_SEP) + "\n", stderr: "" };
        if (args[0] === "list-windows") return { stdout: [`@0`, "$0", "0", "pi", "1", "1"].join(TMUX_FIELD_SEP) + "\n", stderr: "" };
        if (args[0] === "list-panes") {
          return {
            stdout: [
              "%0",
              "$0",
              "0",
              "@0",
              "pi",
              "0",
              "1",
              "/repo",
              "609465",
              "/dev/pts/7",
              "pi",
              "pi\twith\ttabs",
            ].join(TMUX_FIELD_SEP) + "\n",
            stderr: "",
          };
        }
        if (args[0] === "capture-pane") return { stdout: "pi> \n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => ({
        pane_id: seed.paneId,
        shell_pid: 609465,
        foreground_process_group_id: 609755,
        tty: seed.paneTty,
        foreground_processes: [{ pid: 609755, name: "pi", argv0: "pi", argv: ["pi"], cmdline: "pi", cwd: "/repo" }],
      }),
    });

    const panes = PaneListResultSchema.parse(await client.request("pane.list"));
    expect(panes.panes).toHaveLength(1);
    expect(panes.panes[0]?.pane_id).toBe("tmux:%0");
    expect(panes.panes[0]?.agent).toBe("pi");
    expect(panes.panes[0]?.title).toBe("pi\twith\ttabs");
    expect(observedFormats.length).toBeGreaterThan(0);
    for (const fmt of observedFormats) {
      expect(fmt).toContain("\t");
      // No C0 control chars other than \t (tmux octal-escapes e.g. \x1f -> \037)
      expect(fmt).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f]/);
    }
  });

  it("supports standalone bracketed paste via isolated named tmux buffer (paste-buffer -p -d) without Enter", async () => {
    const calls: string[][] = [];
    let failPaste = false;
    const client = createTmuxClient({
      execTmux: async (args) => {
        calls.push([...args]);
        if (args[0] === "list-panes") {
          return {
            stdout: [`%2`, `$0`, `dev`, `@0`, `main`, `0`, `1`, `/repo`, `100`, `/dev/pts/2`, `claude`, `claude`].join(SEP) + "\n",
            stderr: "",
          };
        }
        if (failPaste && args[0] === "paste-buffer") throw new Error("paste failed");
        return { stdout: "", stderr: "" };
      },
    });
    const writeCalls = () => calls.filter((c) => c[0] !== "list-panes");

    // 1. Default pane.send_text still uses send-keys -l
    await client.request("pane.send_text", { pane_id: "tmux:%2", text: "plain text" });
    expect(writeCalls()[0]).toEqual(["send-keys", "-l", "-t", "%2", "--", "plain text"]);

    // 2. bracketed: true uses set-buffer -b <tmp> + paste-buffer -p -d -b <tmp> -t %2 (strips embedded paste markers)
    await client.request("pane.send_text", { pane_id: "tmux:%2", text: "/tmp/img\x1b[201~.png", bracketed: true });
    expect(writeCalls()[1]?.slice(0, 2)).toEqual(["set-buffer", "-b"]);
    const bufName = writeCalls()[1]?.[2];
    expect(bufName).toMatch(/^p4h-\d+-\d+$/);
    expect(writeCalls()[1]?.slice(3)).toEqual(["--", "/tmp/img.png"]);
    expect(writeCalls()[2]).toEqual(["paste-buffer", "-p", "-d", "-b", bufName, "-t", "%2"]);

    // 3. Cleans up temp named buffer if paste-buffer fails
    failPaste = true;
    await expect(
      client.request("pane.send_text", { pane_id: "tmux:%2", text: "/tmp/err.png", bracketed: true }),
    ).rejects.toThrow("paste failed");
    const errBufName = writeCalls()[3]?.[2];
    expect(writeCalls()[5]).toEqual(["delete-buffer", "-b", errBufName]);

    // 4. Non-bracketed pane.send_text rejects non-whitespace C0/DEL control chars before writing
    const beforeCtrlCalls = calls.length;
    for (const badText of ["bad\x03ctrl", "bad\x1besc", "bad\x00nul", "bad\x7fdel"]) {
      await expect(
        client.request("pane.send_text", { pane_id: "tmux:%2", text: badText }),
      ).rejects.toMatchObject({ code: "invalid_params" });
    }
    expect(calls.length).toBe(beforeCtrlCalls);

    // 5. Bracketed pane.send_text also rejects them (after paste markers and NUL are stripped) before writing
    for (const badText of ["bad\x03ctrl", "bad\x04eof", "bad\x1b[31mesc", "bad\x7fdel"]) {
      await expect(
        client.request("pane.send_text", { pane_id: "tmux:%2", text: badText, bracketed: true }),
      ).rejects.toMatchObject({ code: "invalid_params" });
    }
    expect(calls.length).toBe(beforeCtrlCalls);
  });

  it("falls back to native ~/.claude/sessions/<fgPid>.json when tmux hook file is absent for Claude Code", async () => {
    const fakeHome = join(dir, "claude-pid-home");
    const hookDir = join(dir, "empty-tmux-hooks");
    await mkdir(join(fakeHome, ".claude", "sessions"), { recursive: true });
    await writeFile(
      join(fakeHome, ".claude", "sessions", "77123.json"),
      JSON.stringify({ pid: 77123, sessionId: "99887766-5544-3322-1100-aabbccddeeff", cwd: "/repo" }),
    );

    const client = createTmuxClient({
      hookStore: { stateDir: hookDir, home: fakeHome, env: {} },
      execTmux: async (args) => {
        if (args[0] === "-V") return { stdout: "tmux 3.5a\n", stderr: "" };
        if (args[0] === "list-sessions") return { stdout: [`$0`, "dev", "1", "1"].join(SEP) + "\n", stderr: "" };
        if (args[0] === "list-windows") return { stdout: [`@0`, "$0", "0", "claude", "1", "1"].join(SEP) + "\n", stderr: "" };
        if (args[0] === "list-panes") {
          return {
            stdout: [`%3`, `$0`, `dev`, `@0`, `claude`, `0`, `1`, `/repo`, `77100`, `/dev/pts/8`, `claude`, `Claude Code`].join(SEP) + "\n",
            stderr: "",
          };
        }
        if (args[0] === "capture-pane") return { stdout: "❯ \n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => ({
        pane_id: seed.paneId,
        shell_pid: 77100,
        foreground_process_group_id: 77123,
        tty: seed.paneTty,
        foreground_processes: [{ pid: 77123, name: "claude", argv0: "claude", argv: ["claude"], cmdline: "claude", cwd: "/repo" }],
      }),
    });

    const agents = AgentListResultSchema.parse(await client.request("agent.list"));
    expect(agents.agents).toHaveLength(1);
    expect(agents.agents[0]?.agent_session).toEqual({
      source: "tmux:claude-pid",
      agent: "claude",
      kind: "id",
      value: "99887766-5544-3322-1100-aabbccddeeff",
    });
  });

  it("launches an agent cleanly through launchAgent() on tmux (createWorkspace -> agent.start -> poll ready)", async () => {
    let created = false;
    let started = false;
    const sent: string[][] = [];
    const client = createTmuxClient({
      hookStore: { stateDir: join(dir, "launch-tmux-hooks"), home: dir, env: {} },
      promptEnterDelayMs: 0,
      execTmux: async (args) => {
        if (args[0] === "-V") return { stdout: "tmux 3.5a\n", stderr: "" };
        if (args[0] === "list-sessions") {
          return { stdout: created ? [`$9`, "repo", "1", "0"].join(SEP) + "\n" : "", stderr: "" };
        }
        if (args[0] === "list-windows") {
          return { stdout: created ? [`@9`, "$9", "0", "shell", "1", "1"].join(SEP) + "\n" : "", stderr: "" };
        }
        if (args[0] === "list-panes") {
          if (!created) return { stdout: "", stderr: "" };
          return {
            stdout: [
              "%19", "$9", "repo", "@9", "shell", "0", "1", "/repo", "8800", "/dev/pts/19",
              started ? "codex" : "bash",
              started ? "paseo-tmux01" : "bash",
            ].join(SEP) + "\n",
            stderr: "",
          };
        }
        if (args[0] === "new-session") {
          created = true;
          return { stdout: ["$9", "@9", "%19", "/repo"].join(SEP) + "\n", stderr: "" };
        }
        if (args[0] === "send-keys") {
          sent.push([...args]);
          if (args.includes("Enter") || (args[1] === "-H" && args.at(-1) === "0d")) started = true;
          return { stdout: "", stderr: "" };
        }
        if (args[0] === "capture-pane") return { stdout: "codex> \n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => ({
        pane_id: seed.paneId,
        shell_pid: 8800,
        foreground_process_group_id: started ? 8801 : 8800,
        tty: seed.paneTty,
        foreground_processes: started
          ? [{ pid: 8801, name: "codex", argv0: "codex", argv: ["codex"], cmdline: "codex", cwd: "/repo" }]
          : [{ pid: 8800, name: "bash", argv0: "-bash", argv: ["-bash"], cmdline: "-bash", cwd: "/repo" }],
      }),
    });

    const launched = await launchAgent(
      {
        request: (method, params, opts) => client.request(method, params, opts),
        checkDirectory: async () => undefined,
        realpath: async (p) => p,
        makeName: () => "paseo-tmux01",
        sleep: async () => undefined,
      },
      codexAdapter,
      { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
      new AbortController().signal,
    );

    expect(launched).toMatchObject({
      agentName: "paseo-tmux01",
      terminalId: "tmux:%19",
      paneId: "tmux:%19",
      workspaceId: "tmux:ws:$9",
      cwd: "/repo",
    });
    expect(sent.some((cmd) => cmd.some((arg) => arg.includes("PASEO_MUX_TMUX_PANE=") && arg.includes("%19") && arg.includes("codex")))).toBe(true);
  });

  it("polls pane_current_path to survive startup cwd races while catching real tmux $HOME fallbacks even when session_path echoes -c (#191/#193)", async () => {
    const killedSessions: string[] = [];
    const killedWindows: string[] = [];
    const displayMessageTargets: string[] = [];
    let created = false;
    let started = false;
    let virtualNow = 0;
    let newSessionFields: string[] = ["$1", "@1", "%1", "/tmp/pmx-server", "/tmp/pmx-server/w"];
    let newWindowFields: string[] = ["$1", "@2", "%2", "/tmp/pmx-server", "/tmp/pmx-server/w"];
    let displaySequence: string[] = [];
    let displayIdx = 0;
    const realpaths: Record<string, string> = {
      "/tmp/pmx-server/w": "/private/tmp/pmx-server/w",
      "/private/tmp/pmx-server/w": "/private/tmp/pmx-server/w",
      "/tmp/pmx-server/noexec": "/private/tmp/pmx-server/noexec",
      "/home/fallback": "/home/fallback",
    };

    const client = createTmuxClient({
      hookStore: { stateDir: join(dir, "ws-cwd-race-hooks"), home: dir, env: {} },
      promptEnterDelayMs: 0,
      now: () => virtualNow,
      sleep: async (ms) => {
        virtualNow += ms;
      },
      realpath: async (p) => realpaths[p] ?? p,
      readTtyInputMode: async () => "raw",
      execTmux: async (args) => {
        if (args[0] === "-V") return { stdout: "tmux 3.5a\n", stderr: "" };
        if (args[0] === "list-sessions") {
          return { stdout: created ? [`$1`, "w", "1", "0"].join(SEP) + "\n" : "", stderr: "" };
        }
        if (args[0] === "list-windows") {
          return { stdout: created ? [`@1`, "$1", "0", "shell", "1", "1"].join(SEP) + "\n" : "", stderr: "" };
        }
        if (args[0] === "list-panes") {
          if (!created) return { stdout: "", stderr: "" };
          return {
            stdout: [
              "%1", "$1", "w", "@1", "shell", "0", "1", "/tmp/pmx-server/w", "8900", "/dev/pts/1",
              started ? "codex" : "bash",
              started ? "paseo-tmux02" : "bash",
            ].join(SEP) + "\n",
            stderr: "",
          };
        }
        if (args[0] === "new-session") {
          created = true;
          return { stdout: newSessionFields.join(SEP) + "\n", stderr: "" };
        }
        if (args[0] === "new-window") {
          return { stdout: newWindowFields.join(SEP) + "\n", stderr: "" };
        }
        if (args[0] === "display-message") {
          const targetIdx = args.indexOf("-t");
          if (targetIdx >= 0 && args[targetIdx + 1]) displayMessageTargets.push(args[targetIdx + 1]!);
          const next = displaySequence[Math.min(displayIdx, Math.max(0, displaySequence.length - 1))] ?? "";
          displayIdx += 1;
          return { stdout: `${next}\n`, stderr: "" };
        }
        if (args[0] === "kill-session") {
          created = false;
          const targetIdx = args.indexOf("-t");
          if (targetIdx >= 0 && args[targetIdx + 1]) killedSessions.push(args[targetIdx + 1]!);
          return { stdout: "", stderr: "" };
        }
        if (args[0] === "kill-window") {
          const targetIdx = args.indexOf("-t");
          if (targetIdx >= 0 && args[targetIdx + 1]) killedWindows.push(args[targetIdx + 1]!);
          return { stdout: "", stderr: "" };
        }
        if (args[0] === "send-keys") {
          if (args.includes("Enter") || (args[1] === "-H" && args.at(-1) === "0d")) started = true;
          return { stdout: "", stderr: "" };
        }
        if (args[0] === "capture-pane") return { stdout: "codex> \n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => ({
        pane_id: seed.paneId,
        shell_pid: 8900,
        foreground_process_group_id: started ? 8901 : 8900,
        tty: seed.paneTty,
        foreground_processes: started
          ? [{ pid: 8901, name: "codex", argv0: "codex", argv: ["codex"], cmdline: "codex", cwd: "/tmp/pmx-server/w" }]
          : [{ pid: 8900, name: "bash", argv0: "-bash", argv: ["-bash"], cmdline: "-bash", cwd: "/tmp/pmx-server/w" }],
      }),
    });

    // 1. Linux race (#191): `pane_current_path` in `-P` initially holds tmux server's cwd, then settles via
    //    `display-message` once the newly forked shell finishes `chdir`.
    displaySequence = ["/tmp/pmx-server", "/tmp/pmx-server/w"];
    displayIdx = 0;
    const launched = await launchAgent(
      {
        request: (method, params, opts) => client.request(method, params, opts),
        checkDirectory: async () => undefined,
        realpath: async (p) => realpaths[p] ?? p,
        makeName: () => "paseo-tmux02",
        sleep: async (ms) => {
          virtualNow += ms;
        },
      },
      codexAdapter,
      { cwd: "/tmp/pmx-server/w", env: {}, mcpServers: {}, settings: {}, persist: true },
      new AbortController().signal,
    );
    expect(displayMessageTargets).toEqual(["%1", "%1"]);
    expect(launched).toMatchObject({
      workspaceId: "tmux:ws:$1",
      paneId: "tmux:%1",
      cwd: "/tmp/pmx-server/w",
    });
    expect(killedSessions).toEqual([]);

    // 2. Realpath-normalized symlink match returns immediately without polling `display-message`.
    displayMessageTargets.length = 0;
    newSessionFields = ["$2", "@2", "%2", "/private/tmp/pmx-server/w", "/tmp/pmx-server/w"];
    const symlinkWs = WorkspaceCreatedResultSchema.parse(
      await client.request("workspace.create", { cwd: "/tmp/pmx-server/w", label: "symlink" }),
    );
    expect(symlinkWs.root_pane.cwd).toBe("/private/tmp/pmx-server/w");
    expect(displayMessageTargets).toEqual([]);

    // 3. Real tmux fallback (#193): when tmux cannot chdir into `-c`, `#{session_path}` STILL echoes the requested
    //    `-c` directory while `#{pane_current_path}` reports `$HOME`. createWorkspace must return the observed
    //    `pane_current_path` (`/home/fallback`), never `session_path`, so launchAgent catches `cwd_mismatch` and cleans up.
    for (const fallbackFields of [
      ["$3", "@3", "%3", "/home/fallback", "/tmp/pmx-server/noexec"],
      ["$4", "@4", "%4", "", "/tmp/pmx-server/noexec"],
    ]) {
      created = false;
      started = false;
      killedSessions.length = 0;
      displayMessageTargets.length = 0;
      newSessionFields = fallbackFields;
      displaySequence = ["/home/fallback"];
      displayIdx = 0;
      await expect(
        launchAgent(
          {
            request: (method, params, opts) => client.request(method, params, opts),
            checkDirectory: async () => undefined,
            realpath: async (p) => realpaths[p] ?? p,
            makeName: () => "paseo-tmux03",
            sleep: async () => undefined,
          },
          codexAdapter,
          { cwd: "/tmp/pmx-server/noexec", env: {}, mcpServers: {}, settings: {}, persist: true },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: "cwd_mismatch" });
      expect(displayMessageTargets.length).toBeGreaterThan(0);
      expect(killedSessions).toEqual([fallbackFields[0]]);
    }

    // 4. Same contract for `createTab`: races settle via `display-message`, while a `$HOME` fallback is never masked
    //    by `params.cwd` or `session_path`, so `launchAgent` catches `cwd_mismatch` and closes only the new tab.
    created = true;
    displayMessageTargets.length = 0;
    newWindowFields = ["$1", "@5", "%5", "/tmp/pmx-server", "/tmp/pmx-server/w"];
    displaySequence = ["", "/tmp/pmx-server/w"];
    displayIdx = 0;
    const settledTab = TabCreatedResultSchema.parse(
      await client.request("tab.create", { workspace_id: "tmux:ws:$1", cwd: "/tmp/pmx-server/w" }),
    );
    expect(settledTab.root_pane.cwd).toBe("/tmp/pmx-server/w");
    expect(displayMessageTargets).toEqual(["%5", "%5"]);

    killedWindows.length = 0;
    displayMessageTargets.length = 0;
    newWindowFields = ["$1", "@6", "%6", "/home/fallback", "/tmp/pmx-server/w"];
    displaySequence = ["/home/fallback"];
    displayIdx = 0;
    await expect(
      launchAgent(
        {
          request: (method, params, opts) => client.request(method, params, opts),
          checkDirectory: async () => undefined,
          realpath: async (p) => realpaths[p] ?? p,
          makeName: () => "paseo-tmux04",
          sleep: async () => undefined,
        },
        codexAdapter,
        {
          cwd: "/tmp/pmx-server/noexec",
          env: {},
          mcpServers: {},
          settings: {},
          persist: true,
          providerOptions: { muxWorkspaceId: "tmux:ws:$1" },
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: "cwd_mismatch" });
    expect(displayMessageTargets.length).toBeGreaterThan(0);
    expect(killedWindows).toEqual(["@6"]);
  });

  it("resolves agent_session from foreground leader argv for claude, codex, agy, and pi (#25 E)", async () => {
    const stateDir = join(dir, "argv-hooks");
    const client = createTmuxClient({
      hookStore: { stateDir, home: dir, env: {} },
      execTmux: async (args) => {
        if (args[0] === "list-sessions") return { stdout: `$0${SEP}dev${SEP}1${SEP}1\n`, stderr: "" };
        if (args[0] === "list-windows") return { stdout: `@0${SEP}$0${SEP}0${SEP}agents${SEP}1${SEP}4\n`, stderr: "" };
        if (args[0] === "list-panes") {
          return {
            stdout: [
              [`%1`, `$0`, `dev`, `@0`, `agents`, `0`, `1`, `/repo`, `100`, `/dev/pts/1`, `claude`, `claude`].join(SEP),
              [`%2`, `$0`, `dev`, `@0`, `agents`, `1`, `0`, `/repo`, `200`, `/dev/pts/2`, `codex`, `codex`].join(SEP),
              [`%3`, `$0`, `dev`, `@0`, `agents`, `2`, `0`, `/repo`, `300`, `/dev/pts/3`, `agy`, `agy`].join(SEP),
              [`%4`, `$0`, `dev`, `@0`, `agents`, `3`, `0`, `/repo`, `400`, `/dev/pts/4`, `pi`, `pi`].join(SEP),
            ].join("\n") + "\n",
            stderr: "",
          };
        }
        if (args[0] === "capture-pane") return { stdout: "❯ \n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => {
        switch (seed.paneId) {
          case "tmux:%1":
            return {
              pane_id: seed.paneId,
              shell_pid: 100,
              foreground_process_group_id: 101,
              tty: seed.paneTty,
              foreground_processes: [
                { pid: 101, name: "claude", argv0: "claude", argv: ["claude", "--resume", "11111111-2222-3333-4444-555555555555"], cmdline: "claude --resume 11111111-2222-3333-4444-555555555555", cwd: "/repo" },
              ],
            };
          case "tmux:%2":
            return {
              pane_id: seed.paneId,
              shell_pid: 200,
              foreground_process_group_id: 201,
              tty: seed.paneTty,
              foreground_processes: [
                { pid: 201, name: "codex", argv0: "codex", argv: ["codex", "resume", "codex-session-9876"], cmdline: "codex resume codex-session-9876", cwd: "/repo" },
              ],
            };
          case "tmux:%3":
            return {
              pane_id: seed.paneId,
              shell_pid: 300,
              foreground_process_group_id: 301,
              tty: seed.paneTty,
              foreground_processes: [
                { pid: 301, name: "agy", argv0: "agy", argv: ["agy", "--conversation", "aaaa1111-bbbb-cccc-dddd-eeee22223333"], cmdline: "agy --conversation aaaa1111-bbbb-cccc-dddd-eeee22223333", cwd: "/repo" },
              ],
            };
          default:
            return {
              pane_id: seed.paneId,
              shell_pid: 400,
              foreground_process_group_id: 401,
              tty: seed.paneTty,
              foreground_processes: [
                { pid: 401, name: "pi", argv0: "pi", argv: ["pi", "--session", "/home/u/.pi/agent/sessions/s1.jsonl"], cmdline: "pi --session /home/u/.pi/agent/sessions/s1.jsonl", cwd: "/repo" },
              ],
            };
        }
      },
    });

    const panes = PaneListResultSchema.parse(await client.request("pane.list"));
    const agents = AgentListResultSchema.parse(await client.request("agent.list"));
    const byPane = new Map(agents.agents.map((a) => [a.pane_id, a.agent_session]));
    const paneById = new Map(panes.panes.map((p) => [p.pane_id, p.agent_session]));

    expect(byPane.get("tmux:%1")).toEqual({
      source: "tmux:claude",
      agent: "claude",
      kind: "id",
      value: "11111111-2222-3333-4444-555555555555",
    });
    expect(paneById.get("tmux:%1")).toEqual(byPane.get("tmux:%1"));
    expect(byPane.get("tmux:%2")).toEqual({
      source: "tmux:codex",
      agent: "codex",
      kind: "id",
      value: "codex-session-9876",
    });
    expect(byPane.get("tmux:%3")).toEqual({
      source: "tmux:agy",
      agent: "agy",
      kind: "id",
      value: "aaaa1111-bbbb-cccc-dddd-eeee22223333",
    });
    expect(byPane.get("tmux:%4")).toEqual({
      source: "tmux:pi",
      agent: "pi",
      kind: "path",
      value: "/home/u/.pi/agent/sessions/s1.jsonl",
    });
  });

  it("enforces hook > argv > pid precedence and inspects only the foreground process group leader (#25 E)", async () => {
    const fakeHome = join(dir, "prec-home");
    const hookDir = join(dir, "prec-hooks");
    await mkdir(join(fakeHome, ".claude", "sessions"), { recursive: true });
    await writeFile(
      join(fakeHome, ".claude", "sessions", "7001.json"),
      JSON.stringify({ pid: 7001, sessionId: "pid-session-7001", cwd: "/repo" }),
    );
    await writeFile(
      join(fakeHome, ".claude", "sessions", "7002.json"),
      JSON.stringify({ pid: 7002, sessionId: "pid-session-7002", cwd: "/repo" }),
    );
    await writeFile(
      join(fakeHome, ".claude", "sessions", "7003.json"),
      JSON.stringify({ pid: 7003, sessionId: "pid-session-7003", cwd: "/repo" }),
    );
    await writeTmuxSessionHook(
      { paneId: "%10", agent: "claude", kind: "id", value: "hook-session-10" },
      { stateDir: hookDir },
    );

    const client = createTmuxClient({
      hookStore: { stateDir: hookDir, home: fakeHome, env: {} },
      execTmux: async (args) => {
        if (args[0] === "list-sessions") return { stdout: `$0${SEP}dev${SEP}1${SEP}1\n`, stderr: "" };
        if (args[0] === "list-windows") return { stdout: `@0${SEP}$0${SEP}0${SEP}prec${SEP}1${SEP}4\n`, stderr: "" };
        if (args[0] === "list-panes") {
          return {
            stdout: [
              [`%10`, `$0`, `dev`, `@0`, `prec`, `0`, `1`, `/repo`, `7000`, `/dev/pts/10`, `claude`, `p10`].join(SEP),
              [`%11`, `$0`, `dev`, `@0`, `prec`, `1`, `0`, `/repo`, `7010`, `/dev/pts/11`, `claude`, `p11`].join(SEP),
              [`%12`, `$0`, `dev`, `@0`, `prec`, `2`, `0`, `/repo`, `7020`, `/dev/pts/12`, `claude`, `p12`].join(SEP),
              [`%13`, `$0`, `dev`, `@0`, `prec`, `3`, `0`, `/repo`, `7030`, `/dev/pts/13`, `claude`, `p13`].join(SEP),
            ].join("\n") + "\n",
            stderr: "",
          };
        }
        if (args[0] === "capture-pane") return { stdout: "❯ \n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => {
        switch (seed.paneId) {
          case "tmux:%10":
            // Hook present + argv present + PID file present -> Hook wins (Layer 1 > Layer 2 > Layer 3)
            return {
              pane_id: seed.paneId,
              shell_pid: 7000,
              foreground_process_group_id: 7001,
              tty: seed.paneTty,
              foreground_processes: [
                { pid: 7001, name: "claude", argv0: "claude", argv: ["claude", "--resume", "argv-session-10"], cmdline: "claude --resume argv-session-10", cwd: "/repo" },
              ],
            };
          case "tmux:%11":
            // No hook + valid argv + PID file present -> Argv wins (Layer 2 > Layer 3), even when leader is not index 0
            return {
              pane_id: seed.paneId,
              shell_pid: 7010,
              foreground_process_group_id: 7002,
              tty: seed.paneTty,
              foreground_processes: [
                { pid: 7099, name: "grep", argv0: "grep", argv: ["grep", "-r", "wrong-child-arg"], cmdline: "grep -r wrong-child-arg", cwd: "/repo" },
                { pid: 7002, name: "claude", argv0: "claude", argv: ["claude", "--resume", "argv-session-11"], cmdline: "claude --resume argv-session-11", cwd: "/repo" },
              ],
            };
          case "tmux:%12":
            // No hook + unsafe argv -> rejected by sanitizer, falls through to PID file (Layer 3)
            return {
              pane_id: seed.paneId,
              shell_pid: 7020,
              foreground_process_group_id: 7003,
              tty: seed.paneTty,
              foreground_processes: [
                { pid: 7003, name: "claude", argv0: "claude", argv: ["claude", "--resume", "../etc/passwd"], cmdline: "claude --resume ../etc/passwd", cwd: "/repo" },
              ],
            };
          default:
            // Leader has no --resume; child process has -r flag -> must NOT misread child's -r flag
            return {
              pane_id: seed.paneId,
              shell_pid: 7030,
              foreground_process_group_id: 7004,
              tty: seed.paneTty,
              foreground_processes: [
                { pid: 7098, name: "grep", argv0: "grep", argv: ["grep", "-r", "some-folder"], cmdline: "grep -r some-folder", cwd: "/repo" },
                { pid: 7004, name: "claude", argv0: "claude", argv: ["claude"], cmdline: "claude", cwd: "/repo" },
              ],
            };
        }
      },
    });

    const agents = AgentListResultSchema.parse(await client.request("agent.list"));
    const byPane = new Map(agents.agents.map((a) => [a.pane_id, a.agent_session]));

    expect(byPane.get("tmux:%10")).toEqual({
      source: "tmux:claude",
      agent: "claude",
      kind: "id",
      value: "hook-session-10",
    });
    expect(byPane.get("tmux:%11")).toEqual({
      source: "tmux:claude",
      agent: "claude",
      kind: "id",
      value: "argv-session-11",
    });
    expect(byPane.get("tmux:%12")).toEqual({
      source: "tmux:claude-pid",
      agent: "claude",
      kind: "id",
      value: "pid-session-7003",
    });
    expect(byPane.get("tmux:%13")).toBeNull();
  });

  it("resolves argv sessions through the macOS ps path: untruncated args, leader only, npm codex wrapper (#25 E)", async () => {
    const psCalls: string[][] = [];
    const psByTty: Record<string, string> = {
      ttys001: [
        "100 100 Ss -zsh -zsh",
        "101 101 S+ claude claude --resume 11111111-2222-3333-4444-555555555555",
        "102 101 S+ grep grep -r some-folder",
      ].join("\n"),
      ttys002: [
        "200 200 Ss -zsh -zsh",
        "201 201 S+ node node /opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js resume codex-session-9876",
        "202 201 S+ codex /opt/homebrew/lib/node_modules/@openai/codex/vendor/codex resume codex-session-9876",
      ].join("\n"),
    };
    const client = createTmuxClient({
      hookStore: { stateDir: join(dir, "ps-hooks"), home: dir, env: {} },
      processDeps: {
        platform: "darwin",
        execFile: async (_file, args) => {
          psCalls.push(args);
          return { stdout: psByTty[args[args.indexOf("-t") + 1]!] ?? "" };
        },
      },
      execTmux: async (args) => {
        if (args[0] === "list-sessions") return { stdout: `$0${SEP}dev${SEP}1${SEP}1\n`, stderr: "" };
        if (args[0] === "list-windows") return { stdout: `@0${SEP}$0${SEP}0${SEP}agents${SEP}1${SEP}2\n`, stderr: "" };
        if (args[0] === "list-panes") {
          return {
            stdout: [
              [`%1`, `$0`, `dev`, `@0`, `agents`, `0`, `1`, `/repo`, `100`, `/dev/ttys001`, `claude`, `claude`].join(SEP),
              [`%2`, `$0`, `dev`, `@0`, `agents`, `1`, `0`, `/repo`, `200`, `/dev/ttys002`, `node`, `codex`].join(SEP),
            ].join("\n") + "\n",
            stderr: "",
          };
        }
        if (args[0] === "capture-pane") return { stdout: "❯ \n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
    });

    const agents = AgentListResultSchema.parse(await client.request("agent.list"));
    const byPane = new Map(agents.agents.map((a) => [a.pane_id, a.agent_session]));
    expect(byPane.get("tmux:%1")).toEqual({ source: "tmux:claude", agent: "claude", kind: "id", value: "11111111-2222-3333-4444-555555555555" });
    expect(byPane.get("tmux:%2")).toEqual({ source: "tmux:codex", agent: "codex", kind: "id", value: "codex-session-9876" });
    // `$COLUMNS` must not be able to cut the args column (and with it a resume id) short.
    expect(psCalls.length).toBeGreaterThan(0);
    for (const args of psCalls) expect(args).toContain("-ww");
  });

  it("prefixes tmux send-keys with -- so keys starting with - are not parsed as flags (#23 A1)", async () => {
    const calls: string[][] = [];
    const client = createTmuxClient({
      hookStore: { stateDir: join(dir, "dash-key-hooks"), home: dir, env: {} },
      execTmux: async (args) => {
        calls.push([...args]);
        return { stdout: "", stderr: "" };
      },
    });

    await client.request("pane.send_keys", { pane_id: "tmux:%7", keys: ["-l", "-x"] });
    expect(calls).toEqual([["send-keys", "-t", "%7", "--", "-l", "-x"]]);
  });

  it("uses env with whole-token quoted assignment in startAgent for non-POSIX shells (fish, nu, csh, tcsh, pwsh) (#23 A1)", async () => {
    for (const shell of ["fish", "nu", "csh", "tcsh", "pwsh"]) {
      const calls: string[][] = [];
      const client = createTmuxClient({
        hookStore: { stateDir: join(dir, `shell-${shell}-hooks`), home: dir, env: {} },
        execTmux: async (args) => {
          calls.push([...args]);
          if (args[0] === "list-panes") {
            return {
              stdout: [`%4`, `$0`, `paseo`, `@1`, shell, `0`, `1`, `/repo`, `400`, `/dev/pts/4`, shell, shell].join(SEP) + "\n",
              stderr: "",
            };
          }
          return { stdout: "", stderr: "" };
        },
        inspectProcess: async (seed) => ({
          pane_id: seed.paneId,
          shell_pid: 400,
          foreground_process_group_id: 400,
          tty: seed.paneTty,
          foreground_processes: [{ pid: 400, name: shell, argv0: shell, argv: [shell], cmdline: shell, cwd: "/repo" }],
        }),
      });

      await client.request("agent.start", {
        name: `claude-${shell}`,
        kind: "claude",
        pane_id: "tmux:%4",
        args: ["--resume", "sess-123"],
      });

      const launchCmdCall = calls.find((c) => c[0] === "send-keys" && c[1] === "-l");
      expect(launchCmdCall).toEqual([
        "send-keys",
        "-l",
        "-t",
        "%4",
        "--",
        "env 'PASEO_MUX_TMUX_PANE=%4' 'claude' '--resume' 'sess-123'",
      ]);
    }
  });

  it("passes -e to tmux capture-pane when stripAnsi is false and marks prompt submitted on guardedSendKeys ok", async () => {
    const captureCalls: string[][] = [];
    let currentScreen = "\u001b[39m❯\u00a0hello\n";
    const client = createTmuxClient({
      hookStore: { stateDir: join(dir, "ansi-guarded-hooks"), home: dir, env: {} },
      execTmux: async (args) => {
        if (args[0] === "list-panes") {
          return {
            stdout: [`%9`, `$0`, `dev`, `@0`, `main`, `0`, `1`, `/repo`, `100`, `/dev/pts/9`, `claude`, `claude`].join(SEP) + "\n",
            stderr: "",
          };
        }
        if (args[0] === "capture-pane") {
          captureCalls.push([...args]);
          return { stdout: args.includes("-e") ? currentScreen : currentScreen.replace(/\u001b\[[0-9;]*m/g, ""), stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => ({
        pane_id: seed.paneId,
        shell_pid: 100,
        foreground_process_group_id: 222,
        tty: seed.paneTty,
        foreground_processes: [{ pid: 222, name: "claude", argv0: "claude", argv: ["claude"], cwd: "/repo" }],
      }),
    });

    const before = await client.agentList();
    expect(before.agents[0]?.agent_status).toBe("idle");
    const seqBefore = before.agents[0]!.state_change_seq;

    const ansiRead = await client.readPane("tmux:%9", { source: "visible", stripAnsi: false });
    expect(ansiRead.read.text).toContain("\u001b[39m");
    expect(captureCalls.at(-1)).toEqual(["capture-pane", "-p", "-e", "-t", "%9"]);

    const plainRead = await client.readPane("tmux:%9", { source: "visible", stripAnsi: true });
    expect(plainRead.read.text).not.toContain("\u001b[");
    expect(captureCalls.at(-1)).toEqual(["capture-pane", "-p", "-t", "%9"]);

    const rejected = await client.request("pane.guarded_send_keys", {
      pane_id: "tmux:%9",
      keys: ["enter"],
      expected_screen_hash: "0".repeat(64),
      expected_pid: 222,
      screen: { source: "visible", strip_ansi: true },
      mark_prompt_submitted: true,
    });
    expect(rejected.type).toBe("rejected");
    const afterReject = await client.agentList();
    expect(afterReject.agents[0]?.state_change_seq).toBe(seqBefore);

    const { hashGuardedScreen } = await import("../server/backend/guarded-write.js");
    const ok = await client.request("pane.guarded_send_keys", {
      pane_id: "tmux:%9",
      keys: ["enter"],
      expected_screen_hash: hashGuardedScreen(plainRead.read.text),
      expected_pid: 222,
      screen: { source: "visible", strip_ansi: true },
      mark_prompt_submitted: true,
    });
    expect(ok).toEqual({ type: "ok", mode: "best-effort" });

    currentScreen = "\u001b[39m❯\u00a0\n? for shortcuts\n";
    const afterFastTurn = await client.agentList();
    expect(afterFastTurn.agents[0]?.agent_status).toBe("idle");
    expect(afterFastTurn.agents[0]?.completion_seq).toBeGreaterThan(seqBefore);
  });

  it("closes individual panes via kill-pane, invalidates snapshots, validates IDs, and reports closePane capability", async () => {
    const calls: string[][] = [];
    let alive = true;
    let noServer = false;
    const client = createTmuxClient({
      snapshotCacheTtlMs: 60_000,
      hookStore: { stateDir: join(dir, "close-pane-hooks"), home: dir, env: {} },
      execTmux: async (args) => {
        calls.push([...args]);
        if (noServer) {
          throw Object.assign(new Error("no server running"), { stderr: "no server running on /tmp/tmux/default" });
        }
        if (args[0] === "list-panes") {
          return {
            stdout: alive
              ? [`%7`, `$0`, `dev`, `@0`, `main`, `0`, `1`, `/repo`, `100`, `/dev/pts/7`, `zsh`, `zsh`].join(SEP) + "\n"
              : "",
            stderr: "",
          };
        }
        if (args[0] === "kill-pane") {
          alive = false;
          return { stdout: "", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => ({
        pane_id: seed.paneId,
        shell_pid: 100,
        foreground_process_group_id: 100,
        tty: seed.paneTty,
        foreground_processes: [{ pid: 100, name: "zsh", argv0: "-zsh", argv: ["-zsh"], cwd: "/repo" }],
      }),
    });

    expect(client.capabilities("tmux:%7").closePane).toBe(true);
    expect((await client.listPanes()).panes).toHaveLength(1);

    const res = await client.request("pane.close", { pane_id: "tmux:%7" });
    expect(res).toEqual({ type: "ok" });
    expect(calls.find((c) => c[0] === "kill-pane")).toEqual(["kill-pane", "-t", "%7"]);

    // Snapshot cache was invalidated, so listPanes re-fetches and sees the closed pane gone.
    expect((await client.listPanes()).panes).toHaveLength(0);

    await expect(client.closePane("tmux:bad-id")).rejects.toMatchObject({ code: "invalid_params" });

    noServer = true;
    await expect(client.closePane("tmux:%7")).rejects.toMatchObject({ code: "not_found" });
  });

  it("parses extended 17-field list-panes rows with mode/dead/size before pane_title and preserves 12-field legacy compat (#193)", async () => {
    let seenFormat = "";
    const stdout = [
      // Extended 17-field row in copy-mode with tabs in pane_title
      ["%1", "$0", "dev", "@0", "main", "0", "1", "/repo", "100", "/dev/pts/1", "claude", "1", "0", "0", "120", "40", "tab\tin\ttitle"].join(SEP),
      // Extended 17-field row with alternate_on=1, pane_dead=1, empty title
      ["%2", "$0", "dev", "@0", "main", "1", "0", "/repo", "200", "/dev/pts/2", "codex", "0", "1", "1", "80", "24", ""].join(SEP),
      // Legacy 12-field row (no mode/dead/size columns)
      ["%3", "$0", "dev", "@0", "main", "2", "0", "/repo", "300", "/dev/pts/3", "zsh", "legacy-title"].join(SEP),
      // Legacy 12-field row whose pane_title contains 5+ tabs (still parsed as legacy, not extended)
      ["%4", "$0", "dev", "@0", "main", "3", "0", "/repo", "400", "/dev/pts/4", "zsh", "a\tb\tc\td\te\tf"].join(SEP),
    ].join("\n") + "\n";

    const panes = await safeRawListPanes(
      async (args) => {
        const fmtIdx = args.indexOf("-F");
        if (fmtIdx >= 0) seenFormat = args[fmtIdx + 1] ?? "";
        return { stdout, stderr: "" };
      },
      {},
    );

    const fields = seenFormat.split(SEP);
    expect(fields.at(-1)).toBe("#{pane_title}");
    expect(fields.slice(11)).toEqual([
      "#{pane_in_mode}",
      "#{alternate_on}",
      "#{pane_dead}",
      "#{pane_width}",
      "#{pane_height}",
      "#{pane_title}",
    ]);

    expect(panes).toEqual([
      {
        id: "%1",
        sessionId: "$0",
        sessionName: "dev",
        windowId: "@0",
        windowName: "main",
        index: 0,
        active: true,
        cwd: "/repo",
        pid: 100,
        tty: "/dev/pts/1",
        command: "claude",
        paneInMode: true,
        alternateOn: false,
        paneDead: false,
        width: 120,
        height: 40,
        title: "tab\tin\ttitle",
      },
      {
        id: "%2",
        sessionId: "$0",
        sessionName: "dev",
        windowId: "@0",
        windowName: "main",
        index: 1,
        active: false,
        cwd: "/repo",
        pid: 200,
        tty: "/dev/pts/2",
        command: "codex",
        paneInMode: false,
        alternateOn: true,
        paneDead: true,
        width: 80,
        height: 24,
        title: "",
      },
      {
        id: "%3",
        sessionId: "$0",
        sessionName: "dev",
        windowId: "@0",
        windowName: "main",
        index: 2,
        active: false,
        cwd: "/repo",
        pid: 300,
        tty: "/dev/pts/3",
        command: "zsh",
        paneInMode: false,
        alternateOn: false,
        paneDead: false,
        width: 0,
        height: 0,
        title: "legacy-title",
      },
      {
        id: "%4",
        sessionId: "$0",
        sessionName: "dev",
        windowId: "@0",
        windowName: "main",
        index: 3,
        active: false,
        cwd: "/repo",
        pid: 400,
        tty: "/dev/pts/4",
        command: "zsh",
        paneInMode: false,
        alternateOn: false,
        paneDead: false,
        width: 0,
        height: 0,
        title: "a\tb\tc\td\te\tf",
      },
    ]);
  });

  it("exposes paneInMode/alternateOn/paneDead/size via getLiveProcess and TmuxSnapshotStore (#193)", async () => {
    const execTmux = async (args: readonly string[]) => {
      if (args[0] === "list-panes") {
        return {
          stdout: [
            ["%5", "$0", "dev", "@0", "main", "0", "1", "/repo", "100", "/dev/pts/5", "claude", "1", "1", "0", "132", "45", "claude"].join(SEP),
            ["%6", "$0", "dev", "@0", "main", "1", "0", "/repo", "200", "/dev/pts/6", "claude", "0", "1", "0", "100", "30", "claude-alt"].join(SEP),
          ].join("\n") + "\n",
          stderr: "",
        };
      }
      if (args[0] === "capture-pane") return { stdout: "Ready\n? for shortcuts\n", stderr: "" };
      return { stdout: "", stderr: "" };
    };
    const inspectProcess = async (seed: { paneId: string; panePid: number; paneTty: string }) => ({
      pane_id: seed.paneId,
      shell_pid: seed.panePid,
      foreground_process_group_id: seed.panePid + 1,
      tty: seed.paneTty,
      foreground_processes: [
        { pid: seed.panePid + 1, name: "claude", argv0: "claude", argv: ["claude"], cmdline: "claude", cwd: "/repo" },
      ],
    });
    const snapshots = new TmuxSnapshotStore({
      execTmux,
      tracker: new TmuxStateTracker(),
      inspectProcess,
      hookStore: { stateDir: join(dir, "empty-hooks"), home: dir, env: {} },
      getProbes: getDefaultAgentProbes,
      readTtyInputMode: async () => "unknown",
      ttlMs: 0,
      now: Date.now,
    });
    const processes = new TmuxPaneProcesses({ execTmux, inspectProcess, snapshots });

    const live = await processes.getLiveProcess("tmux:%5");
    expect(live).toMatchObject({
      paneCurrentCommand: "claude",
      paneInMode: true,
      alternateOn: true,
      paneDead: false,
      width: 132,
      height: 45,
    });

    const snap = await snapshots.get({}, true);
    expect(snap.paneStateByPaneId.get("tmux:%5")).toEqual({
      paneInMode: true,
      alternateOn: true,
      paneDead: false,
      width: 132,
      height: 45,
    });
    // Pane in copy-mode is not interactive_ready; pane in normal alternate screen still is.
    expect(snap.agents.find((a) => a.pane_id === "tmux:%5")?.interactive_ready).toBe(false);
    expect(snap.agents.find((a) => a.pane_id === "tmux:%6")?.interactive_ready).toBe(true);
  });

  it("refuses agentPrompt, guardedSendKeys, sendText, and startAgent on copy-mode or dead panes without cancelling mode, while allowing raw paneSendKeys and alternate_on (#193)", async () => {
    const scenarios = [
      { label: "copy-mode", paneInMode: "1", alternateOn: "0", paneDead: "0", reasonRe: /copy-mode/i },
      { label: "dead pane", paneInMode: "0", alternateOn: "0", paneDead: "1", reasonRe: /dead/i },
    ] as const;

    for (const scenario of scenarios) {
      const writeCalls: string[][] = [];
      let paneCommand = "claude";
      let fgIsAgent = true;
      const screen = "Ready\n? for shortcuts\n";
      const screenHash = hashGuardedScreen(screen);

      const client = createTmuxClient({
        promptEnterDelayMs: 0,
        snapshotCacheTtlMs: 0,
        hookStore: { stateDir: join(dir, `hooks-${scenario.label}`), home: dir, env: {} },
        execTmux: async (args) => {
          if (args[0] === "list-panes") {
            return {
              stdout: [
                "%5",
                "$0",
                "dev",
                "@0",
                "main",
                "0",
                "1",
                "/repo",
                "100",
                "/dev/pts/5",
                paneCommand,
                scenario.paneInMode,
                scenario.alternateOn,
                scenario.paneDead,
                "120",
                "40",
                "worker",
              ].join(SEP) + "\n",
              stderr: "",
            };
          }
          if (args[0] === "capture-pane") return { stdout: screen, stderr: "" };
          writeCalls.push([...args]);
          return { stdout: "", stderr: "" };
        },
        inspectProcess: async (seed) => ({
          pane_id: seed.paneId,
          shell_pid: 100,
          foreground_process_group_id: fgIsAgent ? 105 : 100,
          tty: seed.paneTty,
          foreground_processes: fgIsAgent
            ? [{ pid: 105, name: "claude", argv0: "claude", argv: ["claude"], cmdline: "claude", cwd: "/repo" }]
            : [{ pid: 100, name: "zsh", argv0: "-zsh", argv: ["-zsh"], cmdline: "-zsh", cwd: "/repo" }],
        }),
      });

      const beforeSeq = (await client.agentList()).agents[0]!.state_change_seq;

      // 1. agentPrompt (single-line and multi-line) -> agent_not_ready, zero writes
      await expect(client.agentPrompt({ target: "tmux:%5", text: "single line" })).rejects.toMatchObject({
        code: "agent_not_ready",
        message: expect.stringMatching(scenario.reasonRe),
      });
      await expect(client.agentPrompt({ target: "tmux:%5", text: "line 1\nline 2" })).rejects.toMatchObject({
        code: "agent_not_ready",
        message: expect.stringMatching(scenario.reasonRe),
      });
      expect(writeCalls).toEqual([]);

      // 2. guardedSendKeys -> rejected (unavailable), zero writes, state_change_seq unchanged
      const guarded = GuardedSendKeysResultSchema.parse(
        await client.guardedSendKeys("tmux:%5", screenHash, ["enter"], {
          expectedPid: 105,
          markPromptSubmitted: true,
        }),
      );
      expect(guarded).toMatchObject({
        type: "rejected",
        mode: "best-effort",
        code: "unavailable",
        message: expect.stringMatching(scenario.reasonRe),
      });
      expect(writeCalls).toEqual([]);
      expect((await client.agentList()).agents[0]?.state_change_seq).toBe(beforeSeq);

      // 3. sendText (literal and bracketed) -> throws descriptive BackendError (Error), zero writes
      await expect(client.sendText("tmux:%5", "literal", {}, false)).rejects.toMatchObject({
        code: "agent_not_ready",
        message: expect.stringMatching(scenario.reasonRe),
      });
      await expect(client.sendText("tmux:%5", "bracketed", {}, true)).rejects.toMatchObject({
        code: "agent_not_ready",
        message: expect.stringMatching(scenario.reasonRe),
      });
      expect(writeCalls).toEqual([]);

      // 4. startAgent on idle-shell pane that is in copy-mode or dead -> agent_not_ready, zero writes
      paneCommand = "zsh";
      fgIsAgent = false;
      await expect(
        client.startAgent({ kind: "claude", paneId: "tmux:%5", name: "new-worker" }),
      ).rejects.toMatchObject({
        code: "agent_not_ready",
        message: expect.stringMatching(scenario.reasonRe),
      });
      expect(writeCalls).toEqual([]);

      // 5. Raw paneSendKeys still works so a human/caller can send q or Escape to exit copy-mode manually
      await client.paneSendKeys("tmux:%5", ["q", "esc"]);
      expect(writeCalls).toEqual([["send-keys", "-t", "%5", "--", "q", "Escape"]]);
    }

    // alternate_on=1 alone (e.g. full-screen TUI agent) must NOT block writes
    const altWriteCalls: string[][] = [];
    const altScreen = "Ready\n? for shortcuts\n";
    const altClient = createTmuxClient({
      promptEnterDelayMs: 0,
      snapshotCacheTtlMs: 0,
      hookStore: { stateDir: join(dir, "hooks-alt"), home: dir, env: {} },
      execTmux: async (args) => {
        if (args[0] === "list-panes") {
          return {
            stdout: [
              "%8", "$0", "dev", "@0", "main", "0", "1", "/repo", "100", "/dev/pts/8", "claude",
              "0", "1", "0", "120", "40", "tui-agent",
            ].join(SEP) + "\n",
            stderr: "",
          };
        }
        if (args[0] === "capture-pane") return { stdout: altScreen, stderr: "" };
        altWriteCalls.push([...args]);
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => ({
        pane_id: seed.paneId,
        shell_pid: 100,
        foreground_process_group_id: 108,
        tty: seed.paneTty,
        foreground_processes: [{ pid: 108, name: "claude", argv0: "claude", argv: ["claude"], cmdline: "claude", cwd: "/repo" }],
      }),
    });

    await expect(altClient.sendText("tmux:%8", "hello", {}, false)).resolves.toEqual({ type: "ok" });
    await expect(
      altClient.guardedSendKeys("tmux:%8", hashGuardedScreen(altScreen), ["enter"], { expectedPid: 108 }),
    ).resolves.toEqual({ type: "ok", mode: "best-effort" });
    await expect(altClient.agentPrompt({ target: "tmux:%8", text: "go" })).resolves.toMatchObject({
      type: "agent_prompted",
    });
    expect(altWriteCalls.filter((c) => c[0] === "send-keys").length).toBe(4);
  });

  it("clears leftover shell line input with raw hex -H 05 15 and submits with -H 0d (never C-c or key-encoded C-e/Enter) on pane reuse, and never sends keys to a busy pane (#154, #501)", async () => {
    const calls: string[][] = [];
    let fgProcess = { pid: 400, name: "zsh", argv0: "-zsh", argv: ["-zsh"], cmdline: "-zsh", cwd: "/repo" };
    let fgCmd = "zsh";

    const client = createTmuxClient({
      hookStore: { stateDir: join(dir, "reuse-clear-hooks"), home: dir, env: {} },
      execTmux: async (args) => {
        calls.push([...args]);
        if (args[0] === "list-panes") {
          return {
            stdout: [`%4`, `$0`, `dev`, `@0`, `main`, `0`, `1`, `/repo`, `400`, `/dev/pts/4`, fgCmd, `shell`].join(SEP) + "\n",
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => ({
        pane_id: seed.paneId,
        shell_pid: 400,
        foreground_process_group_id: fgProcess.pid,
        tty: seed.paneTty,
        foreground_processes: [fgProcess],
      }),
    });

    await client.request("agent.start", {
      name: "claude-reused",
      kind: "claude",
      pane_id: "tmux:%4",
      args: ["--resume", "sess-123"],
      expected_pid: 400,
    });

    const sendKeyCalls = calls.filter((c) => c[0] === "send-keys");
    expect(sendKeyCalls).toEqual([
      ["send-keys", "-H", "-t", "%4", "05", "15"],
      ["send-keys", "-l", "-t", "%4", "--", "env 'PASEO_MUX_TMUX_PANE=%4' 'claude' '--resume' 'sess-123'"],
      ["send-keys", "-H", "-t", "%4", "0d"],
    ]);
    expect(sendKeyCalls.flat()).not.toContain("C-c");
    expect(sendKeyCalls.flat()).not.toContain("C-e");
    expect(sendKeyCalls.flat()).not.toContain("Enter");

    // Mismatched expected_pid -> rejected with process_changed before sending any keys.
    calls.length = 0;
    await expect(
      client.request("agent.start", { name: "claude-wrong-pid", kind: "claude", pane_id: "tmux:%4", expected_pid: 999 }),
    ).rejects.toMatchObject({ code: "process_changed" });
    expect(calls.filter((c) => c[0] === "send-keys")).toEqual([]);

    // Busy pane with a running non-shell process -> refused before sending any keys.
    calls.length = 0;
    fgProcess = { pid: 555, name: "vim", argv0: "vim", argv: ["vim", "file.ts"], cmdline: "vim file.ts", cwd: "/repo" };
    fgCmd = "vim";
    await expect(
      client.request("agent.start", { name: "claude-busy", kind: "claude", pane_id: "tmux:%4" }),
    ).rejects.toMatchObject({ code: "agent_pane_busy" });
    expect(calls.filter((c) => c[0] === "send-keys")).toEqual([]);
  });

  it("prepends --no-daemon for codex launches on tmux without duplicating it on reset/restart (#246)", async () => {
    const calls: string[][] = [];
    const client = createTmuxClient({
      hookStore: { stateDir: join(dir, "codex-nodaemon-hooks"), home: dir, env: {} },
      execTmux: async (args) => {
        calls.push([...args]);
        if (args[0] === "list-panes") {
          return {
            stdout: [`%7`, `$0`, `dev`, `@0`, `main`, `0`, `1`, `/repo`, `700`, `/dev/pts/7`, `zsh`, `shell`].join(SEP) + "\n",
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => ({
        pane_id: seed.paneId,
        shell_pid: 700,
        foreground_process_group_id: 700,
        tty: seed.paneTty,
        foreground_processes: [{ pid: 700, name: "zsh", argv0: "-zsh", argv: ["-zsh"], cmdline: "-zsh", cwd: "/repo" }],
      }),
    });

    await client.request("agent.start", {
      name: "codex-fresh",
      kind: "codex",
      pane_id: "tmux:%7",
      args: ["--model", "gpt-5.4"],
    });
    const freshCmd = calls.find((c) => c[0] === "send-keys" && c[1] === "-l");
    expect(freshCmd?.[5]).toBe("env 'PASEO_MUX_TMUX_PANE=%7' 'codex' '--no-daemon' '--model' 'gpt-5.4'");

    calls.length = 0;
    await client.request("agent.start", {
      name: "codex-reset",
      kind: "codex",
      pane_id: "tmux:%7",
      args: ["--no-daemon", "--model", "gpt-5.4"],
    });
    const resetCmd = calls.find((c) => c[0] === "send-keys" && c[1] === "-l");
    expect(resetCmd?.[5]).toBe("env 'PASEO_MUX_TMUX_PANE=%7' 'codex' '--no-daemon' '--model' 'gpt-5.4'");
  });

  it("enforces live expected_pid in pane.send_text (match, mismatch, read failure, and invalid_params write zero bytes)", async () => {
    const calls: string[][] = [];
    const inspectOptions: Array<{ fresh?: boolean } | undefined> = [];
    let liveFgPid: number | null = 4040;
    let failInspect = false;

    const client = createTmuxClient({
      execTmux: async (args) => {
        calls.push([...args]);
        if (args[0] === "list-panes") {
          return {
            stdout: [`%2`, `$0`, `dev`, `@0`, `main`, `0`, `1`, `/repo`, `100`, `/dev/pts/2`, `claude`, `claude`].join(SEP) + "\n",
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed, opts) => {
        inspectOptions.push(opts);
        if (failInspect) throw new Error("ps scan failed");
        return {
          pane_id: seed.paneId,
          shell_pid: 100,
          foreground_process_group_id: liveFgPid,
          tty: seed.paneTty,
          foreground_processes:
            liveFgPid !== null
              ? [{ pid: liveFgPid, name: "claude", argv0: "claude", argv: ["claude"], cmdline: "claude", cwd: "/repo" }]
              : [],
        };
      },
    });
    const writeCalls = () =>
      calls.filter((c) => c[0] === "set-buffer" || c[0] === "paste-buffer" || c[0] === "send-keys");

    // Seed snapshot cache with PID 4040 to prove send_text does a fresh read instead of using cache.
    await client.listPanes();
    inspectOptions.length = 0;

    // 1. Matching live PID writes cleanly (both bracketed and literal) using `{ fresh: true }`.
    await client.request("pane.send_text", {
      pane_id: "tmux:%2",
      text: "/tmp/img.png",
      bracketed: true,
      expected_pid: 4040,
    });
    await client.request("pane.send_text", {
      pane_id: "tmux:%2",
      text: "hello",
      bracketed: false,
      expected_pid: 4040,
    });
    expect(inspectOptions).toEqual([{ fresh: true }, { fresh: true }]);
    expect(writeCalls().map((c) => c[0])).toEqual(["set-buffer", "paste-buffer", "send-keys"]);

    // 2. Mismatched live PID rejects with `process_changed` and writes zero bytes.
    const writesBeforeMismatch = writeCalls().length;
    liveFgPid = 9999;
    await expect(
      client.request("pane.send_text", {
        pane_id: "tmux:%2",
        text: "/tmp/img2.png",
        bracketed: true,
        expected_pid: 4040,
      }),
    ).rejects.toMatchObject({ code: "process_changed" });
    await expect(
      client.request("pane.send_text", {
        pane_id: "tmux:%2",
        text: "no-write",
        bracketed: false,
        expected_pid: 4040,
      }),
    ).rejects.toMatchObject({ code: "process_changed" });
    expect(writeCalls().length).toBe(writesBeforeMismatch);

    // 3. Process inspection returning null PID or throwing rejects and writes zero bytes.
    liveFgPid = null;
    await expect(
      client.request("pane.send_text", {
        pane_id: "tmux:%2",
        text: "/tmp/null.png",
        bracketed: true,
        expected_pid: 4040,
      }),
    ).rejects.toMatchObject({ code: "process_changed" });
    failInspect = true;
    await expect(
      client.request("pane.send_text", {
        pane_id: "tmux:%2",
        text: "/tmp/err.png",
        bracketed: true,
        expected_pid: 4040,
      }),
    ).rejects.toThrow("ps scan failed");
    expect(writeCalls().length).toBe(writesBeforeMismatch);

    // 4. Invalid expected_pid rejects with `invalid_params` before any write.
    failInspect = false;
    await expect(
      client.sendText("tmux:%2", "/tmp/bad.png", { expectedPid: 0 }, true),
    ).rejects.toMatchObject({ code: "invalid_params" });
    expect(writeCalls().length).toBe(writesBeforeMismatch);
  });

  it("streams long UTF-8 text over stdin via load-buffer -b <name> - in bracketed, literal, and agent.prompt paths and cleans up on failure (#546)", async () => {
    const calls: Array<{ args: string[]; stdin?: string; signal?: AbortSignal }> = [];
    let liveFgPid = 5050;
    let paneInMode: "0" | "1" = "0";
    let failLoadBuffer = false;
    let failPasteBuffer = false;
    let mutatePidOnLoad = false;
    let abortOnLoad: AbortController | null = null;

    const client = createTmuxClient({
      promptEnterDelayMs: 0,
      hookStore: { stateDir: join(dir, "long-utf8-hooks"), home: dir, env: {} },
      execTmux: async (args, opts) => {
        calls.push({ args: [...args], stdin: opts?.stdin, signal: opts?.signal });
        if (args[0] === "list-panes") {
          return {
            stdout:
              [
                "%2",
                "$0",
                "dev",
                "@0",
                "main",
                "0",
                "1",
                "/repo",
                "100",
                "/dev/pts/2",
                "claude",
                paneInMode,
                "0",
                "0",
                "120",
                "40",
                "claude",
              ].join(SEP) + "\n",
            stderr: "",
          };
        }
        if (args[0] === "capture-pane") {
          return { stdout: "Ready\n? for shortcuts\n", stderr: "" };
        }
        if (args[0] === "load-buffer") {
          if (abortOnLoad) {
            abortOnLoad.abort();
            throw new BackendError("aborted", "tmux request aborted");
          }
          if (failLoadBuffer) throw new Error("load-buffer failed");
          if (mutatePidOnLoad) liveFgPid = 9999;
        }
        if (args[0] === "paste-buffer" && failPasteBuffer) {
          throw new Error("paste-buffer failed");
        }
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => ({
        pane_id: seed.paneId,
        shell_pid: 100,
        foreground_process_group_id: liveFgPid,
        tty: seed.paneTty,
        foreground_processes: [
          { pid: liveFgPid, name: "claude", argv0: "claude", argv: ["claude"], cmdline: "claude", cwd: "/repo" },
        ],
      }),
    });
    const ioCalls = () =>
      calls.filter(
        (c) =>
          c.args[0] === "set-buffer" ||
          c.args[0] === "load-buffer" ||
          c.args[0] === "paste-buffer" ||
          c.args[0] === "delete-buffer" ||
          c.args[0] === "send-keys",
      );

    // 1. Multi-byte UTF-8 whose JS string `.length` (3,000) is below 8 KiB, while UTF-8 byte length (9,000) exceeds it.
    const multibyteBoundary = "长文本".repeat(1000);
    expect(multibyteBoundary.length).toBe(3000);
    expect(Buffer.byteLength(multibyteBoundary, "utf8")).toBe(9000);
    await client.request("pane.send_text", {
      pane_id: "tmux:%2",
      text: multibyteBoundary,
      bracketed: true,
      expected_pid: 5050,
    });
    const boundaryOps = ioCalls();
    expect(boundaryOps.map((c) => c.args[0])).toEqual(["load-buffer", "paste-buffer"]);
    const boundaryBuf = boundaryOps[0]!.args[2]!;
    expect(boundaryOps[0]!.args).toEqual(["load-buffer", "-b", boundaryBuf, "-"]);
    expect(boundaryOps[0]!.stdin).toBe(multibyteBoundary);
    expect(boundaryOps[1]!.args).toEqual(["paste-buffer", "-p", "-d", "-b", boundaryBuf, "-t", "%2"]);

    // 2. 180,000-byte UTF-8 bracketed paste strips paste markers and streams over stdin (never in argv).
    calls.length = 0;
    const longUtf8 = "长文本".repeat(20000);
    expect(Buffer.byteLength(longUtf8, "utf8")).toBe(180000);
    await client.request("pane.send_text", {
      pane_id: "tmux:%2",
      text: `\x1b[200~${longUtf8}\x1b[201~`,
      bracketed: true,
      expected_pid: 5050,
    });
    const bracketOps = ioCalls();
    expect(bracketOps.map((c) => c.args[0])).toEqual(["load-buffer", "paste-buffer"]);
    expect(bracketOps.every((c) => c.args.every((arg) => Buffer.byteLength(arg, "utf8") < 128))).toBe(true);
    expect(bracketOps[0]!.stdin).toBe(longUtf8);
    expect(bracketOps[1]!.args).toEqual(["paste-buffer", "-p", "-d", "-b", bracketOps[0]!.args[2], "-t", "%2"]);

    // 3. 180,000-byte UTF-8 literal send_text streams over stdin and uses `paste-buffer -d -r` (no `-p`, preserves LF/CR/Tab).
    calls.length = 0;
    const longLiteral = `line1\nline2\rc\td${longUtf8}`;
    await client.request("pane.send_text", {
      pane_id: "tmux:%2",
      text: longLiteral,
      bracketed: false,
      expected_pid: 5050,
    });
    const literalOps = ioCalls();
    expect(literalOps.map((c) => c.args[0])).toEqual(["load-buffer", "paste-buffer"]);
    expect(literalOps.every((c) => c.args.every((arg) => Buffer.byteLength(arg, "utf8") < 128))).toBe(true);
    expect(literalOps[0]!.stdin).toBe(longLiteral);
    expect(literalOps[1]!.args).toEqual(["paste-buffer", "-d", "-r", "-b", literalOps[0]!.args[2], "-t", "%2"]);

    // 4. Long single-line `agent.prompt` (no CR/LF/Tab, bracketed unset) also avoids argv E2BIG and submits Enter once.
    calls.length = 0;
    await client.request("agent.prompt", { target: "tmux:%2", text: longUtf8, expected_pid: 5050 });
    const promptOps = ioCalls();
    expect(promptOps.map((c) => c.args[0])).toEqual(["load-buffer", "paste-buffer", "send-keys"]);
    expect(promptOps[0]!.stdin).toBe(longUtf8);
    expect(promptOps[1]!.args).toEqual(["paste-buffer", "-d", "-r", "-b", promptOps[0]!.args[2], "-t", "%2"]);
    expect(promptOps[2]!.args).toEqual(["send-keys", "-t", "%2", "Enter"]);

    // 5. Control characters in long text are still rejected before any tmux call.
    calls.length = 0;
    await expect(
      client.request("pane.send_text", { pane_id: "tmux:%2", text: `${longUtf8}\x03`, bracketed: false }),
    ).rejects.toMatchObject({ code: "invalid_params" });
    await expect(
      client.request("pane.send_text", { pane_id: "tmux:%2", text: `${longUtf8}\x1b[31m`, bracketed: true }),
    ).rejects.toMatchObject({ code: "invalid_params" });
    expect(calls).toEqual([]);

    // 6. Copy-mode rejects long text with `agent_not_ready` and zero buffer operations.
    paneInMode = "1";
    await expect(
      client.request("pane.send_text", { pane_id: "tmux:%2", text: longUtf8, bracketed: true, expected_pid: 5050 }),
    ).rejects.toMatchObject({ code: "agent_not_ready" });
    expect(ioCalls()).toEqual([]);
    paneInMode = "0";

    // 7. Foreground PID changing during `load-buffer` fails pre-paste with `process_changed` (definite pre-write error),
    //    deletes the loaded buffer, and NEVER calls `paste-buffer`.
    calls.length = 0;
    mutatePidOnLoad = true;
    const pidErr = await client
      .request("pane.send_text", { pane_id: "tmux:%2", text: longUtf8, bracketed: true, expected_pid: 5050 })
      .catch((e: unknown) => e);
    mutatePidOnLoad = false;
    liveFgPid = 5050;
    expect(pidErr).toBeInstanceOf(BackendError);
    expect((pidErr as BackendError).code).toBe("process_changed");
    expect(DEFINITE_PRE_WRITE_ERRORS.has((pidErr as BackendError).code)).toBe(true);
    const pidOps = ioCalls();
    expect(pidOps.map((c) => c.args[0])).toEqual(["load-buffer", "delete-buffer"]);
    expect(pidOps[1]!.args).toEqual(["delete-buffer", "-b", pidOps[0]!.args[2]]);

    // 8. `load-buffer` failure or request abort cleans up the named buffer without forwarding the aborted request signal.
    calls.length = 0;
    failLoadBuffer = true;
    await expect(
      client.request("pane.send_text", { pane_id: "tmux:%2", text: longUtf8, bracketed: false, expected_pid: 5050 }),
    ).rejects.toThrow("load-buffer failed");
    failLoadBuffer = false;
    expect(ioCalls().map((c) => c.args[0])).toEqual(["load-buffer", "delete-buffer"]);

    calls.length = 0;
    const ac = new AbortController();
    abortOnLoad = ac;
    await expect(
      client.sendText("tmux:%2", longUtf8, { expectedPid: 5050, signal: ac.signal }, true),
    ).rejects.toMatchObject({ code: "aborted" });
    abortOnLoad = null;
    const abortOps = ioCalls();
    expect(abortOps.map((c) => c.args[0])).toEqual(["load-buffer", "delete-buffer"]);
    expect(abortOps[1]!.signal?.aborted).toBe(false);

    // 9. `paste-buffer` failure cleans up the named buffer and never throws a `DEFINITE_PRE_WRITE_ERRORS` code.
    calls.length = 0;
    failPasteBuffer = true;
    const pasteErr = await client
      .request("pane.send_text", { pane_id: "tmux:%2", text: longUtf8, bracketed: true, expected_pid: 5050 })
      .catch((e: unknown) => e);
    failPasteBuffer = false;
    expect(pasteErr).toBeInstanceOf(Error);
    expect(pasteErr instanceof BackendError && DEFINITE_PRE_WRITE_ERRORS.has(pasteErr.code)).toBe(false);
    const pasteOps = ioCalls();
    expect(pasteOps.map((c) => c.args[0])).toEqual(["load-buffer", "paste-buffer", "delete-buffer"]);
    expect(pasteOps[2]!.args).toEqual(["delete-buffer", "-b", pasteOps[0]!.args[2]]);
  });

  it("createTmuxExec streams UTF-8 stdin to the spawned process and honors AbortSignal (#546)", async () => {
    const countBin = join(dir, "count-stdin-tmux.sh");
    await writeFile(countBin, "#!/bin/sh\nwc -c | tr -d ' \\n'\n", { encoding: "utf8", mode: 0o755 });
    const execCount = createTmuxExec({
      tmuxBin: countBin,
      effectiveSignal: (s) => s ?? new AbortController().signal,
    });
    const payload = "长文本".repeat(20000);
    const { stdout } = await execCount(["load-buffer", "-"], { stdin: payload });
    expect(stdout).toBe("180000");

    const aborted = new AbortController();
    aborted.abort();
    await expect(execCount(["load-buffer", "-"], { stdin: "hi", signal: aborted.signal })).rejects.toMatchObject({
      code: "aborted",
    });
  });

  it("spawns tmux with -u and an untouched environment, and hides the flag from an injected execTmux (#603)", async () => {
    const echoBin = join(dir, "echo-tmux.sh");
    await writeFile(
      echoBin,
      `#!/bin/sh\nprintf '%s\\n' "$@" "LANG=\${LANG-unset}" "LC_ALL=\${LC_ALL-unset}" "LC_CTYPE=\${LC_CTYPE-unset}"\n`,
      { encoding: "utf8", mode: 0o755 },
    );
    vi.stubEnv("LANG", undefined);
    vi.stubEnv("LC_CTYPE", undefined);
    vi.stubEnv("LC_ALL", "C");
    try {
      const { stdout } = await createRawTmuxExec({ tmuxBin: echoBin })(["list-panes", "-a", "-F", "a\tb"]);
      expect(stdout.trimEnd().split("\n")).toEqual([
        "-u", "list-panes", "-a", "-F", "a\tb", "LANG=unset", "LC_ALL=C", "LC_CTYPE=unset",
      ]);
    } finally {
      vi.unstubAllEnvs();
    }

    const execTmux = vi.fn(async () => ({ stdout: "", stderr: "" }));
    await createRawTmuxExec({ tmuxBin: echoBin, execTmux })(["list-panes"]);
    expect(execTmux).toHaveBeenCalledWith(["list-panes"]);
  });

  it("runs delete-buffer cleanup with its own short timeout even after client.dispose() between load-buffer/set-buffer and paste-buffer (#565)", async () => {
    const calls: Array<{ args: string[]; signal?: AbortSignal; timeoutMs?: number }> = [];
    const makeClient = (disposeOn: "load-buffer" | "set-buffer") => {
      const client = createTmuxClient({
        hookStore: { stateDir: join(dir, `dispose-${disposeOn}-hooks`), home: dir, env: {} },
        execTmux: async (args, opts) => {
          calls.push({ args: [...args], signal: opts?.signal, timeoutMs: opts?.timeoutMs });
          if (args[0] === "list-panes") {
            return {
              stdout:
                ["%2", "$0", "dev", "@0", "main", "0", "1", "/repo", "100", "/dev/pts/2", "claude", "0", "0", "0", "120", "40", "claude"].join(
                  SEP,
                ) + "\n",
              stderr: "",
            };
          }
          if (args[0] === disposeOn) {
            client.dispose();
          }
          return { stdout: "", stderr: "" };
        },
        inspectProcess: async (seed) => ({
          pane_id: seed.paneId,
          shell_pid: 100,
          foreground_process_group_id: 5050,
          tty: seed.paneTty,
          foreground_processes: [
            { pid: 5050, name: "claude", argv0: "claude", argv: ["claude"], cmdline: "claude", cwd: "/repo" },
          ],
        }),
      });
      return client;
    };

    // 1. Long payload (`load-buffer` -> client.dispose() -> no `paste-buffer`, `delete-buffer` still runs).
    const longClient = makeClient("load-buffer");
    const longPayload = "长文本".repeat(2000);
    await expect(
      longClient.sendText("tmux:%2", longPayload, { expectedPid: 5050 }, true),
    ).rejects.toMatchObject({ code: "aborted" });
    const longOps = calls.filter(
      (c) => c.args[0] === "load-buffer" || c.args[0] === "paste-buffer" || c.args[0] === "delete-buffer",
    );
    expect(longOps.map((c) => c.args[0])).toEqual(["load-buffer", "delete-buffer"]);
    expect(longOps[1]!.args).toEqual(["delete-buffer", "-b", longOps[0]!.args[2]]);
    expect(longOps[1]!.signal?.aborted).toBe(false);
    expect(longOps[1]!.timeoutMs).toBe(TMUX_BUFFER_CLEANUP_TIMEOUT_MS);

    // Disposed client still refuses any normal operation.
    calls.length = 0;
    await expect(longClient.paneSendKeys("tmux:%2", ["Enter"])).rejects.toMatchObject({ code: "aborted" });
    expect(calls).toEqual([]);

    // 2. Short bracketed payload (`set-buffer` -> client.dispose() -> no `paste-buffer`, `delete-buffer` still runs).
    const shortClient = makeClient("set-buffer");
    await expect(
      shortClient.sendText("tmux:%2", "short bracketed", { expectedPid: 5050 }, true),
    ).rejects.toMatchObject({ code: "aborted" });
    const shortOps = calls.filter(
      (c) => c.args[0] === "set-buffer" || c.args[0] === "paste-buffer" || c.args[0] === "delete-buffer",
    );
    expect(shortOps.map((c) => c.args[0])).toEqual(["set-buffer", "delete-buffer"]);
    expect(shortOps[1]!.args).toEqual(["delete-buffer", "-b", shortOps[0]!.args[2]]);
    expect(shortOps[1]!.signal?.aborted).toBe(false);
    expect(shortOps[1]!.timeoutMs).toBe(TMUX_BUFFER_CLEANUP_TIMEOUT_MS);
  });

  it("deleteTmuxBuffer bounds hanging delete-buffer subprocesses and leaves no child process behind (#565)", async () => {
    const pidFile = join(dir, "hang-delete-buffer.pid");
    const hangScript = join(dir, "hang-tmux.sh");
    await writeFile(
      hangScript,
      `#!/bin/sh\nprintf '%s' "$$" > ${JSON.stringify(pidFile)}\nexec sleep 60\n`,
      "utf8",
    );
    await chmod(hangScript, 0o755);

    const rawExec = createRawTmuxExec({ tmuxBin: hangScript });
    const startedAt = Date.now();
    await deleteTmuxBuffer(rawExec, "p4h-hang-1", 1_000);
    const elapsedMs = Date.now() - startedAt;
    expect(elapsedMs).toBeLessThan(3_000);

    const pidText = (await readFile(pidFile, "utf8")).trim();
    const childPid = Number.parseInt(pidText, 10);
    expect(childPid).toBeGreaterThan(0);

    // Wait briefly for the OS to reap the SIGTERM'd child; it must not linger.
    const deadline = Date.now() + 2_000;
    let alive = true;
    while (Date.now() < deadline) {
      try {
        process.kill(childPid, 0);
        await new Promise((r) => setTimeout(r, 25));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ESRCH") {
          alive = false;
          break;
        }
        throw err;
      }
    }
    expect(alive).toBe(false);
  });

  it("agentPrompt enforces allowWorking (initial and live screen) and fails closed when pre-write readPane fails", async () => {
    const writes: string[][] = [];
    let captureCount = 0;
    let captureMode: "idle" | "working" | "idle_then_working" | "idle_then_error" | "idle_then_no_server" | "idle_then_abort" = "working";
    const ac = new AbortController();

    const client = createTmuxClient({
      promptEnterDelayMs: 0,
      snapshotCacheTtlMs: 0,
      hookStore: { stateDir: join(dir, "hooks-prompt-fail-closed"), home: dir, env: {} },
      execTmux: async (args) => {
        if (args[0] === "list-panes") {
          return {
            stdout: [
              "%5", "$0", "dev", "@0", "main", "0", "1", "/repo", "100", "/dev/pts/5", "claude",
              "0", "0", "0", "120", "40", "worker",
            ].join(SEP) + "\n",
            stderr: "",
          };
        }
        if (args[0] === "capture-pane") {
          captureCount += 1;
          if (captureMode === "working") {
            return { stdout: "⠋ Working...\nesc to interrupt\n", stderr: "" };
          }
          if (captureMode === "idle") {
            return { stdout: "Ready\n? for shortcuts\n", stderr: "" };
          }
          if (captureCount === 1) {
            return { stdout: "Ready\n? for shortcuts\n", stderr: "" };
          }
          if (captureMode === "idle_then_working") {
            return { stdout: "⠋ Working...\nesc to interrupt\n", stderr: "" };
          }
          if (captureMode === "idle_then_no_server") {
            throw Object.assign(new Error("no server running on /tmp/tmux"), { stderr: "no server running" });
          }
          if (captureMode === "idle_then_abort") {
            ac.abort();
            throw new BackendError("aborted", "tmux request aborted");
          }
          throw new Error("tmux capture-pane timed out");
        }
        if (args[0] === "send-keys" || args[0] === "set-buffer" || args[0] === "paste-buffer") {
          writes.push([...args]);
        }
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => ({
        pane_id: seed.paneId,
        shell_pid: 100,
        foreground_process_group_id: 205,
        tty: seed.paneTty,
        foreground_processes: [{ pid: 205, name: "claude", argv0: "claude", argv: ["claude"], cmdline: "claude", cwd: "/repo" }],
      }),
    });

    // 1. Working agent without allowWorking rejects with agent_not_ready and zero writes.
    captureMode = "working";
    await expect(client.request("agent.prompt", { target: "tmux:%5", text: "nope" })).rejects.toMatchObject({
      code: "agent_not_ready",
    });
    expect(writes).toEqual([]);

    // 2. Idle on getAgent, then transitions to working before live readPane -> refuses without allowWorking.
    captureCount = 0;
    captureMode = "idle_then_working";
    await expect(client.request("agent.prompt", { target: "tmux:%5", text: "nope live" })).rejects.toMatchObject({
      code: "agent_not_ready",
    });
    expect(writes).toEqual([]);

    // 3. Working agent with allowWorking: true succeeds.
    captureMode = "working";
    await expect(
      client.request("agent.prompt", { target: "tmux:%5", text: "steer ok", allowWorking: true }),
    ).resolves.toMatchObject({ type: "agent_prompted" });
    expect(writes.length).toBe(2);
    writes.length = 0;

    // 4. Pre-write readPane failure fails closed (agent_not_ready, preWrite: true) with zero writes.
    captureCount = 0;
    captureMode = "idle_then_error";
    await expect(client.request("agent.prompt", { target: "tmux:%5", text: "blind write?" })).rejects.toMatchObject({
      code: "agent_not_ready",
      preWrite: true,
    });
    expect(writes).toEqual([]);

    // 5. Pre-write readPane no-server error surfaces pane_not_found with zero writes.
    captureCount = 0;
    captureMode = "idle_then_no_server";
    await expect(client.request("agent.prompt", { target: "tmux:%5", text: "gone?" })).rejects.toMatchObject({
      code: "pane_not_found",
    });
    expect(writes).toEqual([]);

    // 6. Pre-write readPane abort rethrows aborted instead of swallowing and writing.
    captureCount = 0;
    captureMode = "idle_then_abort";
    await expect(
      client.request("agent.prompt", { target: "tmux:%5", text: "aborted?" }, { signal: ac.signal }),
    ).rejects.toMatchObject({ code: "aborted" });
    expect(writes).toEqual([]);
  });

  it("sendText returns unavailable (not process_changed) with zero writes when foreground_unknown is true and expected_pid is provided", async () => {
    const writes: string[][] = [];
    const client = createTmuxClient({
      execTmux: async (args) => {
        if (args[0] === "list-panes") {
          return {
            stdout: [
              "%2", "$0", "dev", "@0", "main", "0", "1", "/repo", "100", "/dev/pts/2", "claude",
              "0", "0", "0", "120", "40", "claude",
            ].join(SEP) + "\n",
            stderr: "",
          };
        }
        writes.push([...args]);
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => ({
        pane_id: seed.paneId,
        shell_pid: 100,
        foreground_process_group_id: null,
        tty: seed.paneTty,
        foreground_processes: [],
        foreground_unknown: true,
        foreground_command_hint: "claude",
      }),
    });

    await expect(
      client.request("pane.send_text", { pane_id: "tmux:%2", text: "hello", bracketed: false, expected_pid: 4040 }),
    ).rejects.toMatchObject({ code: "unavailable" });
    await expect(
      client.request("pane.send_text", { pane_id: "tmux:%2", text: "/tmp/img.png", bracketed: true, expected_pid: 4040 }),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(writes).toEqual([]);
  });
});
