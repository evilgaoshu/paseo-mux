import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AgentInfoResultSchema,
  AgentListResultSchema,
  AgentPromptedResultSchema,
  AgentStartedResultSchema,
  PaneListResultSchema,
  PaneProcessInfoResultSchema,
  PaneReadResultSchema,
  PingResultSchema,
  TabCreatedResultSchema,
  TabListResultSchema,
  WorkspaceCreatedResultSchema,
  WorkspaceListResultSchema,
} from "../server/backend/protocol.js";
import {
  clearRexSessionHook,
  createRexClient,
  isRexId,
  mapRexKeyName,
  mapRexProgramStatus,
  parseRexFileUrl,
  parseRexPaneId,
  parseRexTabId,
  parseRexVersionJson,
  parseRexWorkspaceId,
  readRexSessionHook,
  REX_ID_PREFIX,
  rexFocusArgs,
  rexFocusCommand,
  toRexPaneId,
  toRexTabId,
  toRexWorkspaceId,
  writeRexSessionHook,
} from "../server/rex/client.js";
import { launchAgent } from "../server/launch.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
// @ts-expect-error ESM script without .d.ts
import { main as runInstallHooks } from "../scripts/install-tmux-hooks.mjs";

function runHookScript(scriptPath: string, env: NodeJS.ProcessEnv, stdinPayload: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = execFile("/bin/sh", [scriptPath], { env }, (err) => (err ? reject(err) : resolve()));
    child.stdin?.on("error", () => {});
    child.stdin?.end(stdinPayload);
  });
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "rex-client-test-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("Rex ids, helpers, and $REX_BLOCK hook store", () => {
  it("namespaces, validates, and builds safe focus argv while rejecting injection", () => {
    expect(REX_ID_PREFIX).toBe("rex:");
    expect(toRexWorkspaceId("session:s-1")).toBe("rex:session:s-1");
    expect(toRexWorkspaceId("s-1")).toBe("rex:session:s-1");
    expect(parseRexWorkspaceId("rex:session:s-1")).toBe("session:s-1");
    expect(parseRexWorkspaceId("hc:t1")).toBeNull();

    expect(toRexTabId("window:w-1")).toBe("rex:window:w-1");
    expect(parseRexTabId("rex:window:w-1")).toBe("window:w-1");

    expect(toRexPaneId("block:b-1")).toBe("rex:block:b-1");
    expect(parseRexPaneId("rex:block:b-1")).toBe("block:b-1");
    expect(isRexId("rex:block:b-1")).toBe(true);
    expect(isRexId("tmux:%1")).toBe(false);

    expect(() => toRexPaneId("../bad")).toThrow();
    expect(() => toRexPaneId("-flag")).toThrow();
    expect(parseRexPaneId("rex:block:../bad")).toBeNull();

    expect(rexFocusArgs("rex:block:b-1", "rex:session:s-1")).toEqual([
      "--autostart=false",
      "block",
      "focus",
      "-s",
      "session:s-1",
      "block:b-1",
    ]);
    expect(rexFocusCommand("rex:block:b-1")).toBe("rex --autostart=false block focus block:b-1");

    expect(parseRexFileUrl("file://devbox/home/alice/my%20repo")).toBe("/home/alice/my repo");
    expect(parseRexFileUrl("file:///tmp/work")).toBe("/tmp/work");
    expect(parseRexFileUrl("/plain/path")).toBe("/plain/path");
    expect(parseRexFileUrl("")).toBeNull();

    expect(mapRexProgramStatus({ state: "blocked" })).toBe("blocked");
    expect(mapRexProgramStatus({ state: "working" })).toBe("working");
    expect(mapRexProgramStatus({ state: "done" })).toBe("done");
    expect(mapRexProgramStatus({ state: "idle" })).toBe("idle");
    expect(mapRexProgramStatus({ state: "error", kind: "auth" })).toBe("blocked");
    expect(mapRexProgramStatus(null)).toBe("unknown");

    expect(mapRexKeyName("esc")).toBe("escape");
    expect(mapRexKeyName("return")).toBe("enter");
    expect(mapRexKeyName("pgup")).toBe("pageup");
    expect(mapRexKeyName("pgdn")).toBe("pagedown");
    expect(mapRexKeyName("del")).toBe("delete");
    expect(mapRexKeyName("Control+C")).toBe("ctrl+c");

    expect(parseRexVersionJson('{"rex_version":"0.4.2"}')).toBe("0.4.2");
    expect(parseRexVersionJson('{"api_version":2}')).toBe("api-2");
    expect(parseRexVersionJson("Rex 1.14.0 (Perl)")).toBeNull();
  });

  it("writes/reads/clears $REX_BLOCK hooks, rejects symlinks, and executes install-tmux-hooks script with REX_BLOCK", async () => {
    const hookStateDir = join(dir, "rex-sessions");
    await writeRexSessionHook(
      { blockId: "block:b-10", agent: "codex", kind: "id", value: "codex-sess-1" },
      { hookStateDir },
    );
    expect(await readRexSessionHook("block:b-10", "codex", { hookStateDir })).toEqual({
      source: "rex:codex",
      agent: "codex",
      kind: "id",
      value: "codex-sess-1",
    });
    expect(await readRexSessionHook("block:b-10", "claude", { hookStateDir })).toBeNull();
    await clearRexSessionHook("block:b-10", { hookStateDir });
    expect(await readRexSessionHook("block:b-10", "codex", { hookStateDir })).toBeNull();

    // Symlink hook file must be rejected
    const outside = join(dir, "outside.json");
    await writeFile(outside, JSON.stringify({ blockId: "block:b-11", agent: "claude", kind: "id", value: "evil-1" }));
    await mkdir(hookStateDir, { recursive: true });
    await symlink(outside, join(hookStateDir, "block-b-11.json"));
    expect(await readRexSessionHook("block:b-11", "claude", { hookStateDir })).toBeNull();

    // End-to-end execution of generated shell hook with REX_BLOCK
    const fakeHome = join(dir, "home");
    await mkdir(join(fakeHome, ".claude"), { recursive: true });
    expect(runInstallHooks(["--optional"], {}, fakeHome)).toBe(0);
    const scriptPath = join(fakeHome, ".claude", "hooks", "paseo4herdr-tmux-session.sh");
    const payload = JSON.stringify({ session_id: "12345678-1234-1234-1234-1234567890ab" });

    // HERDR_ENV=1 stays strictly no-op
    await runHookScript(
      scriptPath,
      { PATH: process.env.PATH, HOME: fakeHome, HERDR_ENV: "1", REX_BLOCK: "block:b-99", PASEO4HERDR_REX_STATE_DIR: hookStateDir },
      payload,
    );
    expect(await readRexSessionHook("block:b-99", "claude", { hookStateDir })).toBeNull();

    // REX_BLOCK writes block-b-99.json
    await runHookScript(
      scriptPath,
      { PATH: process.env.PATH, HOME: fakeHome, REX_BLOCK: "block:b-99", PASEO4HERDR_REX_STATE_DIR: hookStateDir },
      payload,
    );
    expect(await readRexSessionHook("block:b-99", "claude", { hookStateDir })).toEqual({
      source: "rex:claude",
      agent: "claude",
      kind: "id",
      value: "12345678-1234-1234-1234-1234567890ab",
    });
  });
});

describe("RexClient (mocked execRex runner)", () => {
  it("rejects Debian Perl (R)?ex collision, handles exit code 4 cleanly, and enforces --autostart=false + REX_AUTOSTART=0", async () => {
    // 1. Perl rex returns non-JSON text
    const perlRex = createRexClient({
      execRex: async () => ({ stdout: "Rex 1.14.0\n", stderr: "" }),
    });
    const perlStatus = await perlRex.rexStatus();
    expect(perlStatus.installed).toBe(false);
    expect(perlStatus.diagnostic).toContain("non-Superlogical");
    await expect(perlRex.ping()).rejects.toMatchObject({ code: "rex_unavailable" });

    // 2. Superlogical rex installed, server stopped (exit code 4)
    const seenCalls: Array<{ args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
    const stoppedRex = createRexClient({
      execRex: async (args, opts) => {
        seenCalls.push({ args, env: opts?.env });
        if (args[0] === "version") return { stdout: JSON.stringify({ rex_version: "0.5.1" }), stderr: "" };
        const err = Object.assign(new Error("server unreachable"), { code: 4 });
        throw err;
      },
    });
    const stoppedStatus = await stoppedRex.rexStatus();
    expect(stoppedStatus).toMatchObject({ installed: true, running: false, version: "0.5.1", sessions: 0 });
    await expect(stoppedRex.ping()).rejects.toMatchObject({ code: "rex_unavailable" });
    expect(seenCalls.some((c) => c.args[0] === "--autostart=false" && c.env?.REX_AUTOSTART === "0")).toBe(true);
  });

  it("maps sessions/windows/blocks, OSC 7501 status, 4-layer session refs (hook/argv/claude-pid/OSC 7577), prompts, steer, paste, keys, capture, and lifecycle", async () => {
    const fakeHome = join(dir, "home");
    const hookStateDir = join(dir, "rex-hooks");
    await mkdir(join(fakeHome, ".claude", "sessions"), { recursive: true });
    await writeFile(
      join(fakeHome, ".claude", "sessions", "4100.json"),
      JSON.stringify({ pid: 4100, sessionId: "33333333-4444-4555-8666-777777777777", cwd: "/repo" }),
    );
    await writeRexSessionHook(
      { blockId: "block:b-agy", agent: "agy", kind: "id", value: "22222222-3333-4444-8555-666666666666" },
      { hookStateDir },
    );

    const statusByBlock: Record<string, unknown> = {
      "block:b-claude": { state: "done", app: "claude-code", title: "Review PR" },
      "block:b-agy": { state: "working", app: "antigravity", msg: "Running tests" },
      "block:b-pi": { state: "blocked", app: "pi", kind: "permission" },
      "block:b-shell": null,
    };

    const recordedCalls: Array<{ args: readonly string[]; stdin?: string; env?: NodeJS.ProcessEnv }> = [];
    const client = createRexClient({
      home: fakeHome,
      hookStateDir,
      promptEnterDelayMs: 0,
      env: {},
      execRex: async (args, opts) => {
        recordedCalls.push({ args: [...args], stdin: opts?.stdin, env: opts?.env });
        if (args[0] === "version") return { stdout: JSON.stringify({ rex_version: "1.0.1", api_revision: 31 }), stderr: "" };
        expect(args[0]).toBe("--autostart=false");
        expect(opts?.env?.REX_AUTOSTART).toBe("0");
        const rest = args.slice(1);
        const cmd = rest[0];
        if (cmd === "server" && rest[1] === "status") {
          return { stdout: JSON.stringify({ rex_version: "1.0.1", session_count: 1 }), stderr: "" };
        }
        if (cmd === "ls") {
          return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "Work" }] }), stderr: "" };
        }
        if (cmd === "window" && rest[1] === "ls") {
          expect(rest).toEqual(["window", "ls", "-s", "session:s-1", "--json"]);
          return {
            stdout: JSON.stringify({
              revision: 1,
              session_id: "session:s-1",
              label: "Work",
              active_window_id: "window:w-1",
              windows: [{ window_id: "window:w-1", label: "Agents", focused_block_id: "block:b-claude" }],
            }),
            stderr: "",
          };
        }
        if (cmd === "block" && rest[1] === "ls") {
          expect(rest).toEqual(["block", "ls", "-s", "session:s-1", "--json"]);
          return {
            stdout: JSON.stringify({
              blocks: [
                { block_id: "block:b-claude", window_id: "window:w-1", creator_name: "com.superlogical.terminal", label: "claude", placement: "placed" },
                { block_id: "block:b-agy", window_id: "window:w-1", creator_name: "com.superlogical.terminal", label: "agy", placement: "placed" },
                { block_id: "block:b-pi", window_id: "window:w-1", creator_name: "com.superlogical.terminal", label: "pi", placement: "placed" },
                { block_id: "block:b-shell", window_id: "window:w-1", creator_name: "com.superlogical.terminal", label: "shell", placement: "placed" },
                // Non-terminal block must be ignored
                { block_id: "block:b-other", window_id: "window:w-1", creator_name: "com.superlogical.browser", label: "web" },
              ],
            }),
            stderr: "",
          };
        }
        if (cmd === "block" && rest[1] === "call") {
          const bIdx = rest.indexOf("-b");
          const blockId = rest[bIdx + 1]!;
          const method = rest[bIdx + 2]!;
          if (method === "pwd") return { stdout: JSON.stringify("file://host/home/u/my%20repo"), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify({ title: blockId }), stderr: "" };
          if (method === "program_status") return { stdout: JSON.stringify({ records: statusByBlock[blockId] ? [statusByBlock[blockId]] : [] }), stderr: "" };
          if (method === "program_resume_records") {
            if (blockId === "block:b-pi") {
              return { stdout: JSON.stringify({ records: [{ argv: ["pi", "--session", "/home/u/.pi/s1.jsonl"] }] }), stderr: "" };
            }
            return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          }
          if (method === "process") {
            if (blockId === "block:b-claude") {
              return { stdout: JSON.stringify({ child: { pid: 4000, name: "bash" }, foreground: { pid: 4100, name: "claude", argv0: "claude", cwd: "/repo" } }), stderr: "" };
            }
            if (blockId === "block:b-agy") {
              return { stdout: JSON.stringify({ child: { pid: 4200, name: "bash" }, foreground: { pid: 4201, name: "agy", argv0: "agy", cwd: "/repo" } }), stderr: "" };
            }
            if (blockId === "block:b-pi") {
              return { stdout: JSON.stringify({ child: { pid: 4300, name: "bash" }, foreground: { pid: 4301, name: "pi", argv0: "pi", cwd: "/repo" } }), stderr: "" };
            }
            return { stdout: JSON.stringify({ child: { pid: 4400, name: "dash" }, foreground: { pid: 4400, name: "dash", argv0: "/bin/sh", cwd: "/repo" } }), stderr: "" };
          }
        }
        if (cmd === "capture") {
          return { stdout: "\x1b[32mL1\x1b[0m\nL2\nL3\nL4", stderr: "" };
        }
        if (cmd === "new") {
          return {
            stdout: JSON.stringify({
              session_id: "session:s-2",
              initial_windows: [{ window_id: "window:w-2", block_ids: ["block:b-new"], revision: 1 }],
            }),
            stderr: "",
          };
        }
        if (cmd === "window" && rest[1] === "new") {
          return { stdout: JSON.stringify({ window_id: "window:w-3", block_ids: ["block:b-tab"] }), stderr: "" };
        }
        if (cmd === "run") {
          return { stdout: JSON.stringify({ window_id: "window:w-4", block_ids: ["block:b-run"] }), stderr: "" };
        }
        return { stdout: "{}", stderr: "" };
      },
    });

    const pong = PingResultSchema.parse(await client.ping());
    expect(pong.version).toBe("0.9.5+rex.1.0.1");

    const workspaces = WorkspaceListResultSchema.parse(await client.request("workspace.list"));
    expect(workspaces.workspaces).toHaveLength(1);
    expect(workspaces.workspaces[0]).toMatchObject({ workspace_id: "rex:session:s-1", label: "Work", pane_count: 4 });

    const tabs = TabListResultSchema.parse(await client.request("tab.list"));
    expect(tabs.tabs).toHaveLength(1);
    expect(tabs.tabs[0]).toMatchObject({ tab_id: "rex:window:w-1", label: "Agents" });

    const panes = PaneListResultSchema.parse(await client.request("pane.list"));
    expect(panes.panes).toHaveLength(4);
    expect(panes.panes[0]?.cwd).toBe("/home/u/my repo");

    const agents = AgentListResultSchema.parse(await client.request("agent.list"));
    expect(agents.agents.map((a) => [a.pane_id, a.agent, a.agent_status, a.agent_session?.source, a.agent_session?.value])).toEqual([
      ["rex:block:b-claude", "claude", "done", "rex:claude-pid", "33333333-4444-4555-8666-777777777777"],
      ["rex:block:b-agy", "agy", "working", "rex:agy", "22222222-3333-4444-8555-666666666666"],
      ["rex:block:b-pi", "pi", "blocked", "rex:resume:pi", "/home/u/.pi/s1.jsonl"],
    ]);

    // Process info
    const procInfo = PaneProcessInfoResultSchema.parse(await client.request("pane.process_info", { pane_id: "rex:block:b-claude" }));
    expect(procInfo.process_info).toMatchObject({ pane_id: "rex:block:b-claude", shell_pid: 4000, foreground_process_group_id: 4100 });

    // Prompting: done succeeds via block.event paste + send-key enter; working refused by default; working ALLOWED with allowWorking=true; blocked ALWAYS refused
    const prompted = AgentPromptedResultSchema.parse(
      await client.request("agent.prompt", { target: "rex:block:b-claude", text: "Check tests" }),
    );
    expect(prompted.agent.agent_status).toBe("working");
    const enterCall = recordedCalls.at(-1);
    const pastePromptCall = recordedCalls.at(-2);
    expect(pastePromptCall?.args).toEqual([
      "--autostart=false",
      "api",
      "call",
      "-s",
      "session:s-1",
      "block.event",
      JSON.stringify({ block_id: "block:b-claude", event: { type: "paste", payload: { text: "Check tests" } } }),
    ]);
    expect(enterCall?.args).toEqual(["--autostart=false", "send-key", "-s", "session:s-1", "-b", "block:b-claude", "enter"]);

    await expect(client.request("agent.prompt", { target: "rex:block:b-agy", text: "Wait" })).rejects.toMatchObject({
      code: "agent_not_ready",
    });
    const steered = AgentPromptedResultSchema.parse(
      await client.request("agent.prompt", { target: "rex:block:b-agy", text: "Steer now", allowWorking: true }),
    );
    expect(steered.agent.agent_status).toBe("working");
    expect(recordedCalls.at(-2)?.args[6]).toBe(
      JSON.stringify({ block_id: "block:b-agy", event: { type: "paste", payload: { text: "Steer now" } } }),
    );

    await expect(
      client.request("agent.prompt", { target: "rex:block:b-pi", text: "Blocked", allowWorking: true }),
    ).rejects.toMatchObject({ code: "agent_blocked" });

    // Bracketed paste without Enter uses block.event paste (strips embedded paste markers); plain send_text uses `rex send` stdin
    await client.request("pane.send_text", { pane_id: "rex:block:b-agy", text: "/tmp/a\x1b[201~.png", bracketed: true });
    expect(recordedCalls.at(-1)?.args).toEqual([
      "--autostart=false",
      "api",
      "call",
      "-s",
      "session:s-1",
      "block.event",
      JSON.stringify({ block_id: "block:b-agy", event: { type: "paste", payload: { text: "/tmp/a.png" } } }),
    ]);
    await client.request("pane.send_text", { pane_id: "rex:block:b-agy", text: "raw text" });
    expect(recordedCalls.at(-1)?.args).toEqual(["--autostart=false", "send", "-s", "session:s-1", "-b", "block:b-agy"]);
    expect(recordedCalls.at(-1)?.stdin).toBe("raw text");

    // Key translation
    await client.request("pane.send_keys", { pane_id: "rex:block:b-pi", keys: ["esc", "return", "pgup", "del", "ctrl+c"] });
    expect(recordedCalls.at(-1)?.args).toEqual([
      "--autostart=false",
      "send-key",
      "-s",
      "session:s-1",
      "-b",
      "block:b-pi",
      "escape",
      "enter",
      "pageup",
      "delete",
      "ctrl+c",
    ]);

    // Capture tail slicing + ANSI stripping
    const read = PaneReadResultSchema.parse(await client.request("pane.read", { pane_id: "rex:block:b-claude", lines: 2 }));
    expect(read.read.text).toBe("L3\nL4");

    // Create / launch / rename
    const wsCreated = WorkspaceCreatedResultSchema.parse(
      await client.request("workspace.create", { cwd: "/repo", label: "NewWS" }),
    );
    expect(wsCreated.workspace.workspace_id).toBe("rex:session:s-2");

    const tabCreated = TabCreatedResultSchema.parse(
      await client.request("tab.create", { workspace_id: "rex:session:s-1", cwd: "/repo", label: "Tab2" }),
    );
    expect(tabCreated.tab.tab_id).toBe("rex:window:w-3");

    const started = AgentStartedResultSchema.parse(
      await client.request("agent.start", { name: "cx", kind: "codex", workspace_id: "rex:session:s-1", cwd: "/repo", args: ["-m", "gpt-5"] }),
    );
    expect(started.agent.pane_id).toBe("rex:block:b-run");
    expect(recordedCalls.at(-1)?.args).toEqual([
      "--autostart=false",
      "run",
      "-s",
      "session:s-1",
      "--cwd",
      "/repo",
      "--keep-open",
      "--focus=false",
      "--json",
      "--",
      "codex",
      "-m",
      "gpt-5",
    ]);

    const renamed = AgentInfoResultSchema.parse(
      await client.request("agent.rename", { target: "rex:block:b-claude", name: "reviewer" }),
    );
    expect(renamed.agent.name).toBe("reviewer");
  });

  it("launches an agent cleanly in-place through launchAgent() on Rex (createWorkspace -> agent.start(pane_id) -> poll ready)", async () => {
    let created = false;
    let pollCount = 0;
    const sent: Array<{ args: readonly string[]; stdin?: string }> = [];
    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "launch-rex-hooks"),
      env: {},
      readProcArgv: async () => null,
      execRex: async (args, opts) => {
        sent.push({ args: [...args], stdin: opts?.stdin });
        if (args[0] === "version") return { stdout: JSON.stringify({ rex_version: "1.0.1" }), stderr: "" };
        const rest = args.slice(1);
        const cmd = rest[0];
        if (cmd === "ls") {
          return { stdout: JSON.stringify({ sessions: created ? [{ session_id: "session:s-9", label: "repo" }] : [] }), stderr: "" };
        }
        if (cmd === "new") {
          created = true;
          return {
            stdout: JSON.stringify({
              session_id: "session:s-9",
              initial_windows: [{ window_id: "window:w-9", block_ids: ["block:b-9"] }],
            }),
            stderr: "",
          };
        }
        if (cmd === "window" && rest[1] === "ls") {
          return { stdout: JSON.stringify({ windows: created ? [{ window_id: "window:w-9", session_id: "session:s-9", label: "1", index: 0, active: true }] : [] }), stderr: "" };
        }
        if (cmd === "block" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              blocks: created
                ? [{ block_id: "block:b-9", session_id: "session:s-9", window_id: "window:w-9", creator_name: "com.superlogical.terminal", index: 0, focused: true }]
                : [],
            }),
            stderr: "",
          };
        }
        if (cmd === "block" && rest[1] === "call") {
          const method = rest[rest.indexOf("-b") + 2];
          if (method === "pwd") return { stdout: JSON.stringify("file://host/repo"), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify("agy"), stderr: "" };
          if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          const booted = pollCount >= 2;
          if (method === "program_status") {
            pollCount += 1;
            return { stdout: JSON.stringify(booted ? { app: "antigravity", state: "idle" } : null), stderr: "" };
          }
          if (method === "process") {
            return {
              stdout: JSON.stringify({
                child: { pid: 9000 },
                tty: "/dev/pts/12",
                foreground: booted
                  ? { pid: 9001, name: "agy", argv0: "agy", cwd: "/repo" }
                  : { pid: 9000, name: "bash", argv0: "-bash", cwd: "/repo" },
              }),
              stderr: "",
            };
          }
        }
        return { stdout: "", stderr: "" };
      },
    });

    const launched = await launchAgent(
      {
        request: (method, params, opts) => client.request(method, params, opts),
        checkDirectory: async () => undefined,
        realpath: async (p) => p,
        makeName: () => "paseo-rex01",
        sleep: async () => undefined,
      },
      agyAdapter,
      { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
      new AbortController().signal,
    );

    expect(launched).toMatchObject({
      agentName: "paseo-rex01",
      terminalId: "rex:block:b-9",
      paneId: "rex:block:b-9",
      workspaceId: "rex:session:s-9",
      cwd: "/repo",
    });
    // Launched in-place via `rex send` + `rex send-key enter`, never spawning a second `rex run` block!
    expect(sent.some((c) => c.args[1] === "run")).toBe(false);
    expect(sent.some((c) => c.args[1] === "send" && c.stdin === "agy")).toBe(true);
    expect(sent.some((c) => c.args[1] === "send-key" && c.args.includes("enter"))).toBe(true);
  });
});
