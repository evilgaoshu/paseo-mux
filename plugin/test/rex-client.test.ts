import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AgentInfoResultSchema,
  AgentListResultSchema,
  AgentPromptedResultSchema,
  AgentStartedResultSchema,
  GuardedSendKeysResultSchema,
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
  defaultRexCandidatePaths,
  isRexId,
  isRexPasswordInputMode,
  isValidRexHost,
  mapRexKeyName,
  mapRexProgramStatus,
  parseRexFileUrl,
  parseRexHostsJson,
  parseRexInputModePayload,
  parseRexModesPayload,
  parseRexPaneId,
  parseRexPaneTarget,
  parseRexTabId,
  parseRexTabTarget,
  parseRexVersionJson,
  parseRexWorkspaceId,
  parseRexWorkspaceTarget,
  readRexSessionHook,
  resolveRexBin,
  REX_FORMAT_MAX_BYTES,
  REX_ID_PREFIX,
  rexBlockLabelName,
  rexFocusArgs,
  rexFocusCommand,
  sanitizeRexBlockFilename,
  sliceTailLines,
  toRexPaneId,
  toRexTabId,
  toRexWorkspaceId,
  writeRexSessionHook,
} from "../server/rex/client.js";
import { extractResumeArgvs, extractResumeRecords, parseProcessPayload } from "../server/rex/parse-inspect.js";
import { isPlainShellForeground } from "../server/shell.js";
import { defaultReadProcArgv, defaultReadProcTty } from "../server/rex/transport.js";
import { createCompositeBackend } from "../server/backend/composite.js";
import { PsTableCache } from "../server/backend/ps-table-cache.js";
import { readHint } from "../server/backend/attach.js";
import { hashGuardedScreen } from "../server/backend/guarded-write.js";
import { remoteHostOf } from "../shared/remote.js";
import { launchAgent } from "../server/launch.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { claudeAdapter, isClaudeProcess } from "../server/harness/claude/adapter.js";
import { isCodexProcess } from "../server/harness/codex/adapter.js";
import { isPiProcess } from "../server/harness/pi/adapter.js";
import { createTmuxClient, TMUX_FIELD_SEP } from "../server/tmux/client.js";
import { defaultResolveTty } from "../server/herdr-core/parse.js";
import { TurnTracker, type TurnEffect } from "../server/turns.js";
import { main as runInstallHooks } from "../scripts/install-tmux-hooks.mjs";
import { createFixtureExecRex, hasRecordedRexFixtures, loadRexFixtureBundle } from "./fixtures/rex/replay.js";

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
    const scriptPath = join(fakeHome, ".claude", "hooks", "paseo-mux-tmux-session.sh");
    const payload = JSON.stringify({ session_id: "12345678-1234-1234-1234-1234567890ab" });

    // HERDR_ENV=1 stays strictly no-op
    await runHookScript(
      scriptPath,
      { PATH: process.env.PATH, HOME: fakeHome, HERDR_ENV: "1", REX_BLOCK: "block:b-99", PASEO_MUX_REX_STATE_DIR: hookStateDir },
      payload,
    );
    expect(await readRexSessionHook("block:b-99", "claude", { hookStateDir })).toBeNull();

    // REX_BLOCK writes block-b-99.json
    await runHookScript(
      scriptPath,
      { PATH: process.env.PATH, HOME: fakeHome, REX_BLOCK: "block:b-99", PASEO_MUX_REX_STATE_DIR: hookStateDir },
      payload,
    );
    expect(await readRexSessionHook("block:b-99", "claude", { hookStateDir })).toEqual({
      source: "rex:claude",
      agent: "claude",
      kind: "id",
      value: "12345678-1234-1234-1234-1234567890ab",
    });
  });

  it("extracts live Rex program_resume_records `command` arrays, prioritizes chosen/trusted, and preserves legacy argv/words shapes", () => {
    const livePayload = {
      records: [
        {
          owner: { pid: 2429469, name: "node" },
          program: "pi",
          cwd: "/home/yue/repo/rex",
          reported_at: "2026-12-07T13:04:30Z",
          chosen: true,
          trusted: true,
          rule: "pi",
          command: ["pi", "--session", "01a2509b-0737-7189-abf0-f96735dcb049"],
        },
      ],
    };
    expect(extractResumeArgvs(livePayload)).toEqual([["pi", "--session", "01a2509b-0737-7189-abf0-f96735dcb049"]]);
    expect(extractResumeRecords(livePayload)).toEqual([
      {
        argv: ["pi", "--session", "01a2509b-0737-7189-abf0-f96735dcb049"],
        program: "pi",
        chosen: true,
        trusted: true,
        ownerPid: 2429469,
        ownerName: "node",
      },
    ]);

    // Multiple records: `chosen: true` comes first, then `trusted: true`, then unspecified, then `trusted: false`
    const multiPayload = {
      records: [
        { program: "pi", chosen: false, trusted: false, command: ["pi", "--session", "untrusted-id"] },
        { program: "pi", chosen: false, command: ["pi", "--session", "unspecified-id"] },
        { program: "pi", chosen: false, trusted: true, command: ["pi", "--session", "trusted-unchosen-id"] },
        { program: "pi", chosen: true, trusted: true, command: ["pi", "--session", "chosen-id"] },
        { program: "pi", chosen: false, trusted: true, command: [] },
      ],
    };
    expect(extractResumeArgvs(multiPayload)).toEqual([
      ["pi", "--session", "chosen-id"],
      ["pi", "--session", "trusted-unchosen-id"],
      ["pi", "--session", "unspecified-id"],
      ["pi", "--session", "untrusted-id"],
    ]);

    // Backward compatibility with legacy `argv`, `record`, `words`, and plain string arrays
    expect(extractResumeArgvs({ records: [{ argv: ["pi", "--session", "/a/b.jsonl"] }] })).toEqual([
      ["pi", "--session", "/a/b.jsonl"],
    ]);
    expect(extractResumeArgvs({ record: { command: ["claude", "--resume", "abc-1234"] } })).toEqual([
      ["claude", "--resume", "abc-1234"],
    ]);
    expect(
      extractResumeArgvs({
        words: {
          "100": { argv: ["codex", "resume", "cx-1111"] },
          "200": ["pi", "--session", "pi-2222"],
        },
      }),
    ).toEqual([
      ["codex", "resume", "cx-1111"],
      ["pi", "--session", "pi-2222"],
    ]);
    // When both `command` and `argv` are present on the same record, prefer `command` without duplicating
    expect(
      extractResumeArgvs({
        records: [{ command: ["pi", "--session", "from-command"], argv: ["pi", "--session", "from-argv"] }],
      }),
    ).toEqual([["pi", "--session", "from-command"]]);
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
        if (args[0] === "--autostart=false" && args[1] === "version") {
          return { stdout: JSON.stringify({ rex_version: "0.5.1" }), stderr: "" };
        }
        const err = Object.assign(new Error("server unreachable"), { code: 4 });
        throw err;
      },
    });
    const stoppedStatus = await stoppedRex.rexStatus();
    expect(stoppedStatus).toMatchObject({ installed: true, running: false, version: "0.5.1", sessions: 0 });
    await expect(stoppedRex.ping()).rejects.toMatchObject({ code: "rex_unavailable" });
    expect(seenCalls.length).toBeGreaterThanOrEqual(2);
    expect(seenCalls[0]?.args).toEqual(["--autostart=false", "version", "--json"]);
    expect(seenCalls.every((c) => c.args[0] === "--autostart=false" && c.env?.REX_AUTOSTART === "0")).toBe(true);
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
        expect(args[0]).toBe("--autostart=false");
        expect(opts?.env?.REX_AUTOSTART).toBe("0");
        const rest = args.slice(1);
        const cmd = rest[0];
        if (cmd === "version") return { stdout: JSON.stringify({ rex_version: "1.0.1", api_revision: 31 }), stderr: "" };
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
    expect(pong.version).toBe("1.0.1");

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
    // expected_pid is verified live before writing: mismatch refuses with process_changed (zero writes), match succeeds.
    const callsBeforeMismatch = recordedCalls.length;
    await expect(
      client.request("agent.prompt", { target: "rex:block:b-claude", text: "Check tests", expected_pid: 123 }),
    ).rejects.toMatchObject({ code: "process_changed", message: "The foreground process in the terminal changed" });
    expect(
      recordedCalls.slice(callsBeforeMismatch).some((c) => c.args.includes("block.event") || c.args.includes("send-key")),
    ).toBe(false);
    const promptedWithPid = AgentPromptedResultSchema.parse(
      await client.request("agent.prompt", { target: "rex:block:b-claude", text: "Check tests", expected_pid: 4100 }),
    );
    expect(promptedWithPid.agent.agent_status).toBe("working");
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
      "--no-daemon",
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
        const rest = args[0] === "--autostart=false" ? args.slice(1) : args;
        const cmd = rest[0];
        if (cmd === "version") return { stdout: JSON.stringify({ rex_version: "1.0.1" }), stderr: "" };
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

  it("auto-discovers rex binary from explicit setting, PATH, macOS Rex.app bundle, and ~/.local/bin", async () => {
    const fakeHome = "/Users/alice";
    const bundledMacRex = join(
      fakeHome,
      "Library",
      "Application Support",
      "com.superlogical.rex",
      "RexServer",
      "Versions",
      "Current",
      "Rex Server.app",
      "Contents",
      "MacOS",
      "rex",
    );
    const cliMacRex = join(fakeHome, "Library", "Application Support", "com.superlogical.rex", "RexServer", "CLI", "rex");
    const localBinRex = join(fakeHome, ".local", "bin", "rex");

    expect(defaultRexCandidatePaths(fakeHome, "darwin")).toContain(bundledMacRex);
    expect(defaultRexCandidatePaths(fakeHome, "linux")).toContain(localBinRex);

    // 1. Explicit setting wins and expands ~
    expect(
      await resolveRexBin({
        rexBin: "~/custom/rex",
        home: fakeHome,
        env: { PATH: "/usr/bin" },
        platform: "darwin",
        isExecutable: async () => true,
      }),
    ).toBe("/Users/alice/custom/rex");

    // 2. PATH match wins when present
    expect(
      await resolveRexBin({
        home: fakeHome,
        env: { PATH: "/opt/bin:/usr/bin" },
        platform: "darwin",
        isExecutable: async (p) => p === "/opt/bin/rex" || p === bundledMacRex,
      }),
    ).toBe("/opt/bin/rex");

    // 3. macOS Rex.app bundled binary discovered when rex is not on PATH
    expect(
      await resolveRexBin({
        home: fakeHome,
        env: { PATH: "/usr/bin:/bin" },
        platform: "darwin",
        isExecutable: async (p) => p === bundledMacRex,
      }),
    ).toBe(bundledMacRex);

    // 4. Rex.app CLI wrapper preferred over Versions/Current when present
    expect(
      await resolveRexBin({
        home: fakeHome,
        env: { PATH: "/usr/bin:/bin" },
        platform: "darwin",
        isExecutable: async (p) => p === cliMacRex || p === bundledMacRex,
      }),
    ).toBe(cliMacRex);

    // 5. Linux ~/.local/bin/rex fallback when daemon PATH omits ~/.local/bin
    expect(
      await resolveRexBin({
        home: fakeHome,
        env: { PATH: "/usr/bin:/bin" },
        platform: "linux",
        isExecutable: async (p) => p === localBinRex,
      }),
    ).toBe(localBinRex);

    // 6. Returns null when absent everywhere
    expect(
      await resolveRexBin({
        home: fakeHome,
        env: { PATH: "/usr/bin:/bin" },
        platform: "linux",
        isExecutable: async () => false,
      }),
    ).toBeNull();
  });

  it("validates remote host Rex IDs, focus/read hints, host parsing, and shared remoteMachine detection", () => {
    expect(isValidRexHost("root@jp.evilgaoshu.com")).toBe(true);
    expect(isValidRexHost("yue@100.112.26.64")).toBe(true);
    expect(isValidRexHost("-bad")).toBe(false);
    expect(isValidRexHost("a/../b")).toBe(false);
    expect(isValidRexHost("a/b")).toBe(false);
    expect(isValidRexHost("has space")).toBe(false);

    expect(toRexWorkspaceId("session:s-1", "root@jp.evilgaoshu.com")).toBe("rex:root@jp.evilgaoshu.com/session:s-1");
    expect(toRexTabId("window:w-1", "root@jp.evilgaoshu.com")).toBe("rex:root@jp.evilgaoshu.com/window:w-1");
    expect(toRexPaneId("block:b-1", "yue@100.112.26.64")).toBe("rex:yue@100.112.26.64/block:b-1");

    expect(parseRexWorkspaceTarget("rex:root@jp.evilgaoshu.com/session:s-1")).toEqual({
      host: "root@jp.evilgaoshu.com",
      id: "session:s-1",
    });
    expect(parseRexTabTarget("rex:root@jp.evilgaoshu.com/window:w-1")).toEqual({
      host: "root@jp.evilgaoshu.com",
      id: "window:w-1",
    });
    expect(parseRexPaneTarget("rex:yue@100.112.26.64/block:b-1")).toEqual({
      host: "yue@100.112.26.64",
      id: "block:b-1",
    });
    expect(parseRexPaneTarget("rex:block:b-1")).toEqual({ host: null, id: "block:b-1" });
    expect(parseRexPaneTarget("rex:-bad/block:b-1")).toBeNull();
    expect(sanitizeRexBlockFilename("rex:yue@100.112.26.64/block:b-1")).toBeNull();

    expect(remoteHostOf("rex:yue@100.112.26.64/block:b-1")).toBe("yue@100.112.26.64");
    expect(remoteHostOf("rex:root@jp.evilgaoshu.com/session:s-1")).toBe("root@jp.evilgaoshu.com");
    expect(remoteHostOf("rex:block:b-1")).toBeNull();

    expect(rexFocusArgs("rex:yue@100.112.26.64/block:b-1", "rex:yue@100.112.26.64/session:s-1")).toEqual([
      "--autostart=false",
      "-S",
      "yue@100.112.26.64",
      "block",
      "focus",
      "-s",
      "session:s-1",
      "block:b-1",
    ]);
    expect(() => rexFocusArgs("rex:yue@100.112.26.64/block:b-1", "rex:root@jp.evilgaoshu.com/session:s-1")).toThrow();
    expect(readHint("rex:yue@100.112.26.64/block:b-1")).toBe(
      "rex --autostart=false -S 'yue@100.112.26.64' capture -b 'block:b-1'",
    );

    expect(
      parseRexHostsJson(
        JSON.stringify({
          hosts: [
            { host: { label: "root@jp.evilgaoshu.com", endpoints: ["ssh://root@jp.evilgaoshu.com"] } },
            { host: { label: "yue@100.112.26.64", endpoints: ["ssh://yue@100.112.26.64"] } },
            { host: { label: "yue@100.112.26.64", endpoints: ["ssh://yue@100.112.26.64"] } },
            { host: { label: "-invalid-flag" } },
          ],
        }),
      ),
    ).toEqual(["root@jp.evilgaoshu.com", "yue@100.112.26.64"]);
  });

  it("discovers local + configured remote Rex hosts, isolates unreachable hosts, skips local PID/hook lookups on remotes, and coalesces concurrent overview calls", async () => {
    const fakeHome = join(dir, "multi-home");
    const hookStateDir = join(dir, "multi-hooks");
    // Write a local Claude PID session file for PID 7777 — must NOT bleed onto a remote block that happens to have PID 7777!
    await mkdir(join(fakeHome, ".claude", "sessions"), { recursive: true });
    await writeFile(join(fakeHome, ".claude", "sessions", "7777.json"), JSON.stringify({ sessionId: "local-secret-sess" }));
    await writeRexSessionHook({ blockId: "block:b-rem", agent: "pi", kind: "id", value: "local-hook-leak" }, { hookStateDir });

    const seenCalls: string[][] = [];
    let procArgvCalls = 0;

    const client = createRexClient({
      home: fakeHome,
      hookStateDir,
      env: {},
      localCacheTtlMs: 2000,
      remoteCacheTtlMs: 5000,
      hostListCacheTtlMs: 5000,
      readProcArgv: async () => {
        procArgvCalls += 1;
        return null;
      },
      execRex: async (args) => {
        seenCalls.push([...args]);
        let idx = args[0] === "--autostart=false" ? 1 : 0;
        if (args[idx] === "version") return { stdout: JSON.stringify({ rex_version: "1.0.1" }), stderr: "" };
        let host: string | null = null;
        if (args[idx] === "-S") {
          host = args[idx + 1] ?? null;
          idx += 2;
        }
        const rest = args.slice(idx);

        if (!host && rest[0] === "hosts" && rest[1] === "list") {
          return {
            stdout: JSON.stringify({
              hosts: [
                { host: { label: "root@jp.evilgaoshu.com" } },
                { host: { label: "yue@100.112.26.64" } },
                { host: { label: "offline.example.com" } },
              ],
            }),
            stderr: "",
          };
        }
        if (host === "offline.example.com") {
          throw Object.assign(new Error("ssh connection refused"), { code: 4 });
        }
        if (rest[0] === "server" && rest[1] === "status") {
          return { stdout: JSON.stringify({ rex_version: "1.0.1", session_count: 1 }), stderr: "" };
        }
        if (rest[0] === "ls") {
          if (!host) return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-loc", label: "Onboarding" }] }), stderr: "" };
          if (host === "root@jp.evilgaoshu.com") {
            return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-jp", label: "twilight-river" }] }), stderr: "" };
          }
          if (host === "yue@100.112.26.64") {
            return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-deb", label: "crisp-bay" }] }), stderr: "" };
          }
        }
        // Return Rex 1.0.1 window ls with embedded layers[].blocks[] — should NOT trigger a separate `block ls` call!
        if (rest[0] === "window" && rest[1] === "ls") {
          if (!host) {
            return {
              stdout: JSON.stringify({
                active_window_id: "window:w-loc",
                windows: [
                  {
                    window_id: "window:w-loc",
                    label: "Main",
                    focused_block_id: "block:b-loc",
                    layers: [{ blocks: [{ block_id: "block:b-loc", label: "shell", creator_name: "com.superlogical.terminal" }] }],
                  },
                ],
              }),
              stderr: "",
            };
          }
          if (host === "root@jp.evilgaoshu.com") {
            return {
              stdout: JSON.stringify({
                active_window_id: "window:w-jp",
                windows: [
                  {
                    window_id: "window:w-jp",
                    label: "WinJP",
                    focused_block_id: "block:b-jp",
                    layers: [{ blocks: [{ block_id: "block:b-jp", label: "shell", creator_name: "com.superlogical.terminal" }] }],
                  },
                ],
              }),
              stderr: "",
            };
          }
          if (host === "yue@100.112.26.64") {
            return {
              stdout: JSON.stringify({
                active_window_id: "window:w-deb",
                windows: [
                  {
                    window_id: "window:w-deb",
                    label: "WinDeb",
                    focused_block_id: "block:b-rem",
                    layers: [{ blocks: [{ block_id: "block:b-rem", label: "shell", creator_name: "com.superlogical.terminal" }] }],
                  },
                ],
              }),
              stderr: "",
            };
          }
        }
        if (rest[0] === "block" && rest[1] === "ls") {
          throw new Error("block ls should not be called when window ls includes layers");
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest[rest.indexOf("-b") + 2];
          if (!host) {
            if (method === "process") return { stdout: JSON.stringify({ child: { pid: 100 }, foreground: { pid: 101, name: "zsh", argv0: "-zsh", cwd: "/Users/yue" } }), stderr: "" };
            if (method === "pwd") return { stdout: JSON.stringify({ pwd: "file://MacBook-Pro.local/Users/yue" }), stderr: "" };
            if (method === "title") return { stdout: JSON.stringify({ title: "yue@MacBook-Pro:~" }), stderr: "" };
            if (method === "program_status") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          }
          if (host === "root@jp.evilgaoshu.com") {
            if (method === "process") return { stdout: JSON.stringify({ child: { pid: 500 }, foreground: { pid: 500, name: "bash", argv0: "-bash", cwd: "/root" } }), stderr: "" };
            if (method === "pwd") return { stdout: "{}", stderr: "" };
            if (method === "title") return { stdout: JSON.stringify({ title: "" }), stderr: "" };
            if (method === "program_status") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          }
          if (host === "yue@100.112.26.64") {
            if (method === "process") return { stdout: JSON.stringify({ child: { pid: 7770 }, foreground: { pid: 7777, name: "node", argv0: "pi", cwd: "/home/yue/repo/rex" } }), stderr: "" };
            if (method === "pwd") return { stdout: "{}", stderr: "" };
            if (method === "title") return { stdout: JSON.stringify({ title: "π - rex" }), stderr: "" };
            if (method === "program_status") return { stdout: JSON.stringify({ records: [{ app: "pi", state: "done" }] }), stderr: "" };
            if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          }
        }
        if (rest[0] === "capture") {
          return { stdout: `captured from ${host ?? "local"}`, stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });

    // Concurrent overview fan-out should coalesce into ONE pass across all hosts
    const [ws, tabs, panes, agents] = await Promise.all([
      client.listWorkspaces(),
      client.listTabs(),
      client.listPanes(),
      client.agentList(),
    ]);

    expect(ws.workspaces.map((w) => [w.workspace_id, w.label])).toEqual([
      ["rex:session:s-loc", "Onboarding"],
      ["rex:root@jp.evilgaoshu.com/session:s-jp", "twilight-river"],
      ["rex:yue@100.112.26.64/session:s-deb", "crisp-bay"],
    ]);
    expect(tabs.tabs.map((t) => t.tab_id)).toEqual([
      "rex:window:w-loc",
      "rex:root@jp.evilgaoshu.com/window:w-jp",
      "rex:yue@100.112.26.64/window:w-deb",
    ]);
    expect(panes.panes.map((p) => [p.pane_id, p.agent, p.cwd])).toEqual([
      ["rex:block:b-loc", null, "/Users/yue"],
      ["rex:root@jp.evilgaoshu.com/block:b-jp", null, "/root"],
      ["rex:yue@100.112.26.64/block:b-rem", "pi", "/home/yue/repo/rex"],
    ]);
    expect(agents.agents).toHaveLength(1);
    expect(agents.agents[0]).toMatchObject({
      pane_id: "rex:yue@100.112.26.64/block:b-rem",
      agent: "pi",
      agent_status: "done",
      title: "π - rex",
      agent_session: null, // Must NOT have picked up local hook file or local PID file!
    });

    // Only the local block should have consulted local `/proc` argv enrichment
    expect(procArgvCalls).toBe(1);
    // Coalesced: `ls --json` ran once per host (local + jp + deb + offline = 4 total, NOT 16!)
    const lsCalls = seenCalls.filter((c) => c.includes("ls") && !c.includes("window") && !c.includes("hosts"));
    expect(lsCalls).toHaveLength(4);

    // An overview (`cached`) `pane.process_info` serves from the snapshot cache without another SSH call
    const callsBeforeProc = seenCalls.length;
    const procInfo = await client.paneProcessInfo("rex:yue@100.112.26.64/block:b-rem", {}, true);
    expect(procInfo.process_info.foreground_process_group_id).toBe(7777);
    expect(seenCalls.length).toBe(callsBeforeProc);
    // An identity check (the default) reads the host live
    const liveProc = await client.paneProcessInfo("rex:yue@100.112.26.64/block:b-rem");
    expect(liveProc.process_info.foreground_process_group_id).toBe(7777);
    expect(seenCalls.length).toBeGreaterThan(callsBeforeProc);

    // Targeted remote action (`pane.read`) routes with `-S <host>`
    const captured = await client.readPane("rex:root@jp.evilgaoshu.com/block:b-jp");
    expect(captured.read).toEqual({
      pane_id: "rex:root@jp.evilgaoshu.com/block:b-jp",
      text: "captured from root@jp.evilgaoshu.com",
    });
  });

  it("bounds cold-start wait for slow remote hosts while finishing background cache warm-up", async () => {
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });

    const client = createRexClient({
      home: dir,
      env: {},
      localCacheTtlMs: 5000,
      remoteCacheTtlMs: 5000,
      hostListCacheTtlMs: 5000,
      remoteColdWaitMs: 30,
      execRex: async (args) => {
        const hostIdx = args.indexOf("-S");
        const host = hostIdx !== -1 ? args[hostIdx + 1] : null;
        if (!host && args.includes("hosts")) {
          return { stdout: JSON.stringify({ hosts: [{ host: { label: "slow.example.com" } }] }), stderr: "" };
        }
        if (host === "slow.example.com") {
          await slowGate;
          if (args.includes("ls") && !args.includes("window")) {
            return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-slow", label: "slow-ws" }] }), stderr: "" };
          }
          if (args.includes("window")) {
            return {
              stdout: JSON.stringify({
                windows: [
                  {
                    window_id: "window:w-slow",
                    label: "W",
                    focused_block_id: "block:b-slow",
                    layers: [{ blocks: [{ block_id: "block:b-slow", label: "shell", creator_name: "com.superlogical.terminal" }] }],
                  },
                ],
              }),
              stderr: "",
            };
          }
          return { stdout: "{}", stderr: "" };
        }
        if (args.includes("ls") && !args.includes("window")) {
          return { stdout: JSON.stringify({ sessions: [] }), stderr: "" };
        }
        return { stdout: "{}", stderr: "" };
      },
    });

    // First cold call returns promptly after 30ms without blocking on slow remote host
    const first = await client.listWorkspaces();
    expect(first.workspaces).toEqual([]);

    // Once background fetch completes, next call immediately returns the cached slow remote host
    releaseSlow();
    await new Promise((r) => setTimeout(r, 25));
    const second = await client.listWorkspaces();
    expect(second.workspaces.map((w) => w.workspace_id)).toEqual(["rex:slow.example.com/session:s-slow"]);
  });

  it("preserves warm remote cache across transient SSH failures, expires after 3 consecutive failures, and caches cold offline backoff", async () => {
    let remoteHealthy = true;
    let offlineAttempts = 0;

    const client = createRexClient({
      home: dir,
      env: {},
      localCacheTtlMs: 20,
      remoteCacheTtlMs: 25,
      hostListCacheTtlMs: 5000,
      remoteColdWaitMs: 200,
      execRex: async (args) => {
        const hostIdx = args.indexOf("-S");
        const host = hostIdx !== -1 ? args[hostIdx + 1] : null;
        if (!host && args.includes("hosts")) {
          return {
            stdout: JSON.stringify({
              hosts: [
                { host: { label: "flaky.example.com" } },
                { host: { label: "offline.example.com" } },
              ],
            }),
            stderr: "",
          };
        }
        if (host === "offline.example.com") {
          offlineAttempts += 1;
          throw Object.assign(new Error("ssh timeout"), { code: 4 });
        }
        if (host === "flaky.example.com") {
          if (!remoteHealthy) throw Object.assign(new Error("transient ssh hiccup"), { code: 4 });
          if (args.includes("ls") && !args.includes("window")) {
            return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-flaky", label: "flaky-ws" }] }), stderr: "" };
          }
          if (args.includes("window")) {
            return {
              stdout: JSON.stringify({
                windows: [
                  {
                    window_id: "window:w-flaky",
                    label: "W",
                    focused_block_id: "block:b-flaky",
                    layers: [{ blocks: [{ block_id: "block:b-flaky", label: "shell", creator_name: "com.superlogical.terminal" }] }],
                  },
                ],
              }),
              stderr: "",
            };
          }
          return { stdout: "{}", stderr: "" };
        }
        if (args.includes("ls") && !args.includes("window")) {
          return { stdout: JSON.stringify({ sessions: [] }), stderr: "" };
        }
        return { stdout: "{}", stderr: "" };
      },
    });

    // Warm up flaky host; offline host fails cold and gets cached empty backoff
    const warm = await client.listWorkspaces();
    expect(warm.workspaces.map((w) => w.workspace_id)).toEqual(["rex:flaky.example.com/session:s-flaky"]);
    expect(offlineAttempts).toBe(1);

    // Immediate next poll within TTL should NOT retry offline host
    await client.listWorkspaces();
    expect(offlineAttempts).toBe(1);

    // Trigger failure #1 & #2 after TTL expiry -> warm cache must still be preserved
    remoteHealthy = false;
    await new Promise((r) => setTimeout(r, 35));
    await client.listWorkspaces(); // triggers bg failure #1
    await new Promise((r) => setTimeout(r, 15));
    const afterFail1 = await client.listWorkspaces();
    expect(afterFail1.workspaces.map((w) => w.workspace_id)).toEqual(["rex:flaky.example.com/session:s-flaky"]);

    await new Promise((r) => setTimeout(r, 35));
    await client.listWorkspaces(); // triggers bg failure #2
    await new Promise((r) => setTimeout(r, 15));
    const afterFail2 = await client.listWorkspaces();
    expect(afterFail2.workspaces.map((w) => w.workspace_id)).toEqual(["rex:flaky.example.com/session:s-flaky"]);

    // Failure #3 -> permanently dead host clears stale snapshot
    await new Promise((r) => setTimeout(r, 35));
    await client.listWorkspaces(); // triggers bg failure #3
    await new Promise((r) => setTimeout(r, 15));
    const afterFail3 = await client.listWorkspaces();
    expect(afterFail3.workspaces).toEqual([]);
  });

  it("isolates caller AbortSignal on shared in-flight hosts and local snapshot fetches", async () => {
    let releaseLocal!: () => void;
    const localGate = new Promise<void>((resolve) => {
      releaseLocal = resolve;
    });
    let releaseHosts!: () => void;
    const hostsGate = new Promise<void>((resolve) => {
      releaseHosts = resolve;
    });

    const client = createRexClient({
      home: dir,
      env: {},
      localCacheTtlMs: 2000,
      remoteCacheTtlMs: 2000,
      hostListCacheTtlMs: 2000,
      execRex: async (args) => {
        if (args.includes("hosts")) {
          await hostsGate;
          return { stdout: JSON.stringify({ hosts: [] }), stderr: "" };
        }
        if (args.includes("ls") && !args.includes("window")) {
          await localGate;
          return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-shared", label: "shared" }] }), stderr: "" };
        }
        if (args.includes("window")) {
          return {
            stdout: JSON.stringify({
              windows: [
                {
                  window_id: "window:w-shared",
                  label: "W",
                  focused_block_id: "block:b-shared",
                  layers: [{ blocks: [{ block_id: "block:b-shared", label: "shell", creator_name: "com.superlogical.terminal" }] }],
                },
              ],
            }),
            stderr: "",
          };
        }
        return { stdout: "{}", stderr: "" };
      },
    });

    const abortA = new AbortController();
    const callerA = client.listWorkspaces({ signal: abortA.signal });
    const callerB = client.listPanes();

    // Caller A aborts while both local snapshot and remote host list are in flight
    abortA.abort();
    await expect(callerA).rejects.toMatchObject({ code: "aborted" });

    // Caller B sharing those in-flight promises must still succeed once backend replies
    releaseHosts();
    releaseLocal();
    const panesB = await callerB;
    expect(panesB.panes.map((p) => p.pane_id)).toEqual(["rex:block:b-shared"]);
  });
});

describe("RexClient live validation reads and per-host subscriptions", () => {
  const REMOTE = "yue@100.112.26.64";
  const PANE = `rex:${REMOTE}/block:b-1`;

  /** One remote host with one Pi agent in `block:b-1`; status, pid and reachability are mutable. */
  function remoteFixture() {
    const state = { healthy: true, status: "done", pid: 7777 };
    const execRex = async (args: readonly string[]) => {
      const hostIdx = args.indexOf("-S");
      const host = hostIdx !== -1 ? args[hostIdx + 1] : null;
      const rest = args.filter((arg, i) => arg !== "--autostart=false" && arg !== "-S" && (hostIdx === -1 || i !== hostIdx + 1));
      if (!host) {
        if (rest[0] === "hosts") return { stdout: JSON.stringify({ hosts: [{ host: { label: REMOTE } }] }), stderr: "" };
        if (rest[0] === "ls") return { stdout: JSON.stringify({ sessions: [] }), stderr: "" };
        return { stdout: "{}", stderr: "" };
      }
      if (!state.healthy) throw Object.assign(new Error("ssh: connect to host timed out"), { code: 255 });
      if (rest[0] === "ls") return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "ws" }] }), stderr: "" };
      if (rest[0] === "window") {
        return {
          stdout: JSON.stringify({ windows: [{ window_id: "window:w-1", label: "W", focused_block_id: "block:b-1",
            layers: [{ blocks: [{ block_id: "block:b-1", label: "pi", creator_name: "com.superlogical.terminal" }] }] }] }),
          stderr: "",
        };
      }
      if (rest[0] === "block" && rest[1] === "call") {
        const method = rest[rest.indexOf("-b") + 2];
        if (method === "process") return { stdout: JSON.stringify({ child: { pid: state.pid - 7 }, foreground: { pid: state.pid, name: "node", argv0: "pi", cwd: "/repo" } }), stderr: "" };
        if (method === "title") return { stdout: JSON.stringify({ title: "π" }), stderr: "" };
        if (method === "program_status") return { stdout: JSON.stringify({ records: [{ app: "pi", state: state.status }] }), stderr: "" };
        if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
        return { stdout: "{}", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };
    return { state, execRex };
  }

  it("subscribes a remote pane, unscoped lifecycle subscriptions included, against that host only", async () => {
    const { execRex } = remoteFixture();
    const spawned: string[][] = [];
    const client = createRexClient({
      home: dir,
      env: {},
      execRex,
      spawnRex: (args) => {
        spawned.push([...args]);
        return Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill: () => true });
      },
    });
    const sub = client.subscribe([
      { type: "pane.agent_status_changed", pane_id: PANE },
      { type: "pane.updated" },
      { type: "pane.moved" },
      { type: "pane.agent_detected" },
    ]);
    const iter = sub[Symbol.asyncIterator]();
    await expect(iter.next()).resolves.toEqual({ done: false, value: { event: "observer.connected", data: undefined } });
    expect(spawned).toEqual([["--autostart=false", "-S", REMOTE, "events", "--all", "--json"]]);
    sub.close();
  });

  it("validates against live remote state: status and pid changes show through a warm cache, and an outage throws", async () => {
    const { state, execRex } = remoteFixture();
    const client = createRexClient({
      home: dir,
      env: {},
      execRex,
      localCacheTtlMs: 60_000,
      remoteCacheTtlMs: 60_000,
      hostListCacheTtlMs: 60_000,
      remoteColdWaitMs: 5_000,
    });
    const warm = AgentListResultSchema.parse(await client.request("agent.list", {}));
    expect(warm.agents.map((a) => [a.terminal_id, a.agent_status])).toEqual([[PANE, "done"]]);

    state.status = "working";
    state.pid = 8888;
    const live = AgentListResultSchema.parse(await client.request("agent.list", { terminal_id: PANE }));
    expect(live.agents.map((a) => [a.terminal_id, a.agent_status])).toEqual([[PANE, "working"]]);
    expect(AgentInfoResultSchema.parse(await client.request("agent.get", { target: PANE })).agent.agent_status).toBe("working");
    const proc = PaneProcessInfoResultSchema.parse(await client.request("pane.process_info", { pane_id: PANE })).process_info;
    expect(proc.foreground_process_group_id).toBe(8888);
    // Overview reads may still use the warm cache.
    const cached = PaneProcessInfoResultSchema.parse(await client.request("pane.process_info", { pane_id: PANE, cached: true })).process_info;
    expect(cached.foreground_process_group_id).toBe(7777);

    state.healthy = false;
    await expect(client.request("agent.list", { terminal_id: PANE })).rejects.toThrow(/timed out/);
    await expect(client.request("pane.process_info", { pane_id: PANE })).rejects.toThrow(/timed out/);
    // The overview keeps serving the warm snapshot.
    expect(AgentListResultSchema.parse(await client.request("agent.list", {})).agents).toHaveLength(1);
  });

  it("never serves or caches a snapshot that was in flight across a write", async () => {
    let blocks = ["block:b-1"];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let enteredFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => { enteredFirst = resolve; });
    let windowCalls = 0;
    const client = createRexClient({
      home: dir,
      env: {},
      localCacheTtlMs: 60_000,
      hostListCacheTtlMs: 60_000,
      includeRemoteHosts: false,
      execRex: async (args) => {
        const rest = args.filter((arg) => arg !== "--autostart=false");
        if (rest[0] === "ls") return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "ws" }] }), stderr: "" };
        if (rest[0] === "window") {
          const seen = [...blocks];
          if (++windowCalls === 1) {
            enteredFirst();
            await firstGate;
          }
          return {
            stdout: JSON.stringify({ windows: [{ window_id: "window:w-1", label: "W", focused_block_id: "block:b-1",
              layers: [{ blocks: seen.map((id) => ({ block_id: id, label: "sh", creator_name: "com.superlogical.terminal" })) }] }] }),
            stderr: "",
          };
        }
        return { stdout: "{}", stderr: "" };
      },
    });
    const stale = client.listPanes();
    await firstEntered;
    blocks = ["block:b-1", "block:b-2"];
    await client.request("pane.send_text", { pane_id: "rex:block:b-1", text: "x" });

    const fresh = await client.listPanes();
    expect(fresh.panes.map((p) => p.pane_id)).toEqual(["rex:block:b-1", "rex:block:b-2"]);
    releaseFirst();
    expect((await stale).panes.map((p) => p.pane_id)).toEqual(["rex:block:b-1"]);
    const after = await client.listPanes();
    expect(after.panes.map((p) => p.pane_id)).toEqual(["rex:block:b-1", "rex:block:b-2"]);
  });

  it("rejects in-place agent.start(pane_id) when foreground is not a recognized shell (non-shell, spoofed argv0, or missing process info)", async () => {
    let processPayload: unknown = { child: { pid: 5000 }, foreground: { pid: 5001, name: "vim", argv0: "vim", cwd: "/repo" } };
    const sentCalls: string[][] = [];
    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "fg-check-hooks"),
      env: {},
      includeRemoteHosts: false,
      readProcArgv: async () => null,
      execRex: async (args) => {
        const rest = args.filter((arg) => arg !== "--autostart=false");
        if (rest[0] === "send" || rest[0] === "send-key") sentCalls.push([...rest]);
        if (rest[0] === "ls") return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "ws" }] }), stderr: "" };
        if (rest[0] === "window") {
          return {
            stdout: JSON.stringify({
              windows: [{
                window_id: "window:w-1",
                label: "W",
                focused_block_id: "block:b-1",
                layers: [{ blocks: [{ block_id: "block:b-1", label: "sh", creator_name: "com.superlogical.terminal" }] }],
              }],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest[rest.indexOf("-b") + 2];
          if (method === "process") return { stdout: JSON.stringify(processPayload), stderr: "" };
          if (method === "pwd") return { stdout: JSON.stringify("file://host/repo"), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify("vim"), stderr: "" };
          if (method === "program_status") return { stdout: "null", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });

    // 1. Non-shell foreground (`vim`) -> rejected, nothing typed
    await expect(
      client.request("agent.start", { pane_id: "rex:block:b-1", kind: "claude", name: "c1" }),
    ).rejects.toMatchObject({ code: "agent_pane_busy" });
    expect(sentCalls).toEqual([]);

    // 2. Spoofed argv0 (`exec -a zsh vim`) -> kernel name is still `vim`, rejected
    processPayload = { child: { pid: 5000 }, foreground: { pid: 5002, name: "vim", argv0: "zsh", cwd: "/repo" } };
    await expect(
      client.request("agent.start", { pane_id: "rex:block:b-1", kind: "claude", name: "c2" }),
    ).rejects.toMatchObject({ code: "agent_pane_busy" });
    expect(sentCalls).toEqual([]);

    // 3. Missing/unreadable foreground process info -> fail-closed, rejected
    processPayload = {};
    await expect(
      client.request("agent.start", { pane_id: "rex:block:b-1", kind: "claude", name: "c3" }),
    ).rejects.toMatchObject({ code: "agent_pane_busy" });
    expect(sentCalls).toEqual([]);

    // 4. Idle login shell (`-zsh`) -> allowed and sends command + enter
    processPayload = { child: { pid: 5000 }, foreground: { pid: 5000, name: "-zsh", argv0: "-zsh", cwd: "/repo" } };
    const started = AgentStartedResultSchema.parse(
      await client.request("agent.start", { pane_id: "rex:block:b-1", kind: "claude", name: "c4" }),
    );
    expect(started.agent.pane_id).toBe("rex:block:b-1");
    expect(sentCalls.some((c) => c[0] === "send")).toBe(true);
    expect(sentCalls.some((c) => c[0] === "send-key" && c.includes("enter"))).toBe(true);
  });

  it("tracks per-block monotonic state_change_seq and completion_seq without regressing across agentPrompt, pid changes, or block reconstruction", async () => {
    let blocks: Array<{ block_id: string; window_id: string }> = [
      { block_id: "block:b-1", window_id: "window:w-1" },
      { block_id: "block:b-2", window_id: "window:w-1" },
    ];
    const statusByBlock: Record<string, unknown> = {
      "block:b-1": { state: "idle", app: "claude-code", title: "B1" },
      "block:b-2": { state: "idle", app: "codex", title: "B2" },
    };
    const procByBlock: Record<string, unknown> = {
      "block:b-1": { child: { pid: 4000, name: "bash" }, foreground: { pid: 4100, name: "claude", argv0: "claude", cwd: "/repo" } },
      "block:b-2": { child: { pid: 4200, name: "bash" }, foreground: { pid: 4201, name: "codex", argv0: "codex", cwd: "/repo" } },
    };

    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "seq-hooks"),
      promptEnterDelayMs: 0,
      env: {},
      includeRemoteHosts: false,
      readProcArgv: async () => null,
      execRex: async (args) => {
        const rest = args.filter((arg) => arg !== "--autostart=false");
        if (rest[0] === "ls") {
          return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "Work" }] }), stderr: "" };
        }
        if (rest[0] === "window" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              windows: [
                {
                  window_id: "window:w-1",
                  label: "W1",
                  focused_block_id: "block:b-1",
                  layers: [
                    {
                      blocks: blocks.map((b) => ({
                        block_id: b.block_id,
                        label: b.block_id,
                        creator_name: "com.superlogical.terminal",
                      })),
                    },
                  ],
                },
              ],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const bIdx = rest.indexOf("-b");
          const blockId = rest[bIdx + 1]!;
          const method = rest[bIdx + 2]!;
          if (method === "pwd") return { stdout: JSON.stringify("file://host/repo"), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify(blockId), stderr: "" };
          if (method === "program_status") {
            return { stdout: JSON.stringify({ records: statusByBlock[blockId] ? [statusByBlock[blockId]] : [] }), stderr: "" };
          }
          if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          if (method === "process") return { stdout: JSON.stringify(procByBlock[blockId] ?? {}), stderr: "" };
        }
        return { stdout: "{}", stderr: "" };
      },
    });

    const getAgent = async (paneId: string) => {
      const list = AgentListResultSchema.parse(await client.request("agent.list"));
      return list.agents.find((a) => a.pane_id === paneId);
    };

    // 1. Initial observation: idle -> seq 1, completion null; repeated unchanged poll stays at 1.
    const b1Init = await getAgent("rex:block:b-1");
    const b2Init = await getAgent("rex:block:b-2");
    expect(b1Init).toMatchObject({ agent_status: "idle", state_change_seq: 1, completion_seq: null });
    expect(b2Init).toMatchObject({ agent_status: "idle", state_change_seq: 1, completion_seq: null });
    expect(await getAgent("rex:block:b-1")).toMatchObject({ state_change_seq: 1, completion_seq: null });

    // 2. State transitions on b-1 advance only b-1; working -> done sets completion_seq.
    statusByBlock["block:b-1"] = { state: "working", app: "claude-code", title: "B1" };
    expect(await getAgent("rex:block:b-1")).toMatchObject({ agent_status: "working", state_change_seq: 2, completion_seq: null });
    expect(await getAgent("rex:block:b-2")).toMatchObject({ agent_status: "idle", state_change_seq: 1, completion_seq: null });

    statusByBlock["block:b-1"] = { state: "done", app: "claude-code", title: "B1" };
    expect(await getAgent("rex:block:b-1")).toMatchObject({ agent_status: "done", state_change_seq: 3, completion_seq: 3 });

    // done -> idle increments state_change_seq without altering completion_seq.
    statusByBlock["block:b-1"] = { state: "idle", app: "claude-code", title: "B1" };
    expect(await getAgent("rex:block:b-1")).toMatchObject({ agent_status: "idle", state_change_seq: 4, completion_seq: 3 });

    // 3. agentPrompt shares monotonic state with inspectBlock: never resets to 0 on next inspectBlock,
    // and immediate pre-working idle read does NOT prematurely bump completion_seq.
    const prompted = AgentPromptedResultSchema.parse(
      await client.request("agent.prompt", { target: "rex:block:b-1", text: "Run tests" }),
    );
    expect(prompted.agent).toMatchObject({ agent_status: "working", state_change_seq: 5, completion_seq: 3 });
    expect(await getAgent("rex:block:b-1")).toMatchObject({ agent_status: "idle", state_change_seq: 5, completion_seq: 3 });

    // Actual working -> idle transition advances completion_seq.
    statusByBlock["block:b-1"] = { state: "working", app: "claude-code", title: "B1" };
    expect(await getAgent("rex:block:b-1")).toMatchObject({ agent_status: "working", state_change_seq: 6, completion_seq: 3 });
    statusByBlock["block:b-1"] = { state: "idle", app: "claude-code", title: "B1" };
    expect(await getAgent("rex:block:b-1")).toMatchObject({ agent_status: "idle", state_change_seq: 7, completion_seq: 7 });

    // 4. Foreground and shell PID change in the same block must never regress seq or completion_seq.
    procByBlock["block:b-1"] = { child: { pid: 9000, name: "zsh" }, foreground: { pid: 9100, name: "claude", argv0: "claude", cwd: "/repo" } };
    expect(await getAgent("rex:block:b-1")).toMatchObject({ agent_status: "idle", state_change_seq: 7, completion_seq: 7 });

    // 5. Block exits to shell, disappears from snapshot, is reconstructed with same block id and new pid,
    // and re-launches in-place: state_change_seq must never regress. The departed block's counters are evicted, so
    // the reborn block resumes above the eviction floor with a fresh (null) completion_seq, which reads as "no
    // completion yet" rather than as a regression.
    statusByBlock["block:b-1"] = null;
    procByBlock["block:b-1"] = { child: { pid: 9000, name: "zsh" }, foreground: { pid: 9000, name: "zsh", argv0: "-zsh", cwd: "/repo" } };
    expect(await getAgent("rex:block:b-1")).toBeUndefined(); // observed unknown (seq 8, completion 7)

    blocks = [{ block_id: "block:b-2", window_id: "window:w-1" }];
    expect(await getAgent("rex:block:b-1")).toBeUndefined();

    // Reconstruct block:b-1 with brand-new shell pid and launch an agent in-place.
    blocks = [
      { block_id: "block:b-1", window_id: "window:w-1" },
      { block_id: "block:b-2", window_id: "window:w-1" },
    ];
    procByBlock["block:b-1"] = { child: { pid: 9500, name: "bash" }, foreground: { pid: 9500, name: "bash", argv0: "-bash", cwd: "/repo" } };
    const relaunched = AgentStartedResultSchema.parse(
      await client.request("agent.start", { pane_id: "rex:block:b-1", kind: "claude", name: "reborn" }),
    );
    expect(relaunched.agent.state_change_seq).toBe(9);
    expect(relaunched.agent.completion_seq).toBeNull();

    // Pending-launch inspectBlock preserves seq without regressing to 0.
    expect(await getAgent("rex:block:b-1")).toMatchObject({
      launch_pending: true,
      agent_status: "unknown",
      state_change_seq: 9,
      completion_seq: null,
    });

    // Reconstructed agent becomes idle -> seq advances monotonically to 10.
    procByBlock["block:b-1"] = { child: { pid: 9500, name: "bash" }, foreground: { pid: 9600, name: "claude", argv0: "claude", cwd: "/repo" } };
    statusByBlock["block:b-1"] = { state: "idle", app: "claude-code", title: "Reborn" };
    expect(await getAgent("rex:block:b-1")).toMatchObject({
      agent_status: "idle",
      state_change_seq: 10,
      completion_seq: null,
    });
  });

  it("does not allow a stale in-flight inspectBlock to overwrite post-prompt monotonic counters", async () => {
    let releaseStaleInspect!: () => void;
    const staleGate = new Promise<void>((resolve) => { releaseStaleInspect = resolve; });
    let enteredStale!: () => void;
    const staleEntered = new Promise<void>((resolve) => { enteredStale = resolve; });
    let statusCalls = 0;

    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "race-hooks"),
      promptEnterDelayMs: 0,
      env: {},
      includeRemoteHosts: false,
      readProcArgv: async () => null,
      execRex: async (args) => {
        const rest = args.filter((arg) => arg !== "--autostart=false");
        if (rest[0] === "ls") return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "Work" }] }), stderr: "" };
        if (rest[0] === "window" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              windows: [{ window_id: "window:w-1", label: "W1", focused_block_id: "block:b-1",
                layers: [{ blocks: [{ block_id: "block:b-1", label: "claude", creator_name: "com.superlogical.terminal" }] }] }],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest[rest.indexOf("-b") + 2]!;
          if (method === "pwd") return { stdout: JSON.stringify("file://host/repo"), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify("claude"), stderr: "" };
          if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          if (method === "process") {
            return { stdout: JSON.stringify({ child: { pid: 4000, name: "bash" }, foreground: { pid: 4100, name: "claude", argv0: "claude", cwd: "/repo" } }), stderr: "" };
          }
          if (method === "program_status") {
            statusCalls += 1;
            if (statusCalls === 2) {
              enteredStale();
              await staleGate;
            }
            return { stdout: JSON.stringify({ records: [{ state: "idle", app: "claude-code" }] }), stderr: "" };
          }
        }
        return { stdout: "{}", stderr: "" };
      },
    });

    // Baseline inspection: idle (seq 1)
    const initial = AgentListResultSchema.parse(await client.request("agent.list")).agents[0]!;
    expect(initial).toMatchObject({ state_change_seq: 1, completion_seq: null });

    // Start an inspection that pauses mid-flight while agent.prompt executes and advances seq to 2.
    const staleInspectPromise = client.request("agent.list");
    await staleEntered;
    const prompted = AgentPromptedResultSchema.parse(
      await client.request("agent.prompt", { target: "rex:block:b-1", text: "Hello" }),
    );
    expect(prompted.agent).toMatchObject({ state_change_seq: 2, completion_seq: null });

    releaseStaleInspect();
    const staleResult = AgentListResultSchema.parse(await staleInspectPromise).agents[0]!;
    expect(staleResult.state_change_seq).toBe(2);
    expect(staleResult.completion_seq).toBeNull();
  });

  it("guardedSendKeys with markPromptSubmitted advances state_change_seq like agentPrompt, only when the keys were sent", async () => {
    const screen = "────\n❯ Run tests\n────\n  ? for shortcuts";
    const sendKeyCalls: string[][] = [];
    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "mark-hooks"),
      promptEnterDelayMs: 0,
      env: {},
      includeRemoteHosts: false,
      readProcArgv: async () => null,
      execRex: async (args) => {
        const rest = args.filter((arg) => arg !== "--autostart=false");
        if (rest[0] === "ls") return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "Work" }] }), stderr: "" };
        if (rest[0] === "window" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              windows: [{ window_id: "window:w-1", label: "W1", focused_block_id: "block:b-1",
                layers: [{ blocks: [{ block_id: "block:b-1", label: "claude", creator_name: "com.superlogical.terminal" }] }] }],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "capture") return { stdout: screen, stderr: "" };
        if (rest[0] === "send-key") {
          sendKeyCalls.push(rest);
          return { stdout: "", stderr: "" };
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest[rest.indexOf("-b") + 2]!;
          if (method === "pwd") return { stdout: JSON.stringify("file://host/repo"), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify("claude"), stderr: "" };
          if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          if (method === "process") {
            return { stdout: JSON.stringify({ child: { pid: 4000, name: "bash" }, foreground: { pid: 4100, name: "claude", argv0: "claude", cwd: "/repo" } }), stderr: "" };
          }
          if (method === "program_status") {
            return { stdout: JSON.stringify({ records: [{ state: "idle", app: "claude-code" }] }), stderr: "" };
          }
        }
        return { stdout: "{}", stderr: "" };
      },
    });
    const getAgent = async () => AgentInfoResultSchema.parse(await client.request("agent.get", { target: "rex:block:b-1" })).agent;

    expect(await getAgent()).toMatchObject({ agent_status: "idle", state_change_seq: 1 });
    const hash = hashGuardedScreen(
      PaneReadResultSchema.parse(await client.readPane("rex:block:b-1", { source: "visible", stripAnsi: true })).read.text,
    );

    // A refused guarded write sends nothing and records no submit.
    const refused = await client.guardedSendKeys("rex:block:b-1", "stale-hash", ["enter"], { expectedPid: 4100, markPromptSubmitted: true });
    expect(refused).toMatchObject({ type: "rejected", code: "screen_changed" });
    expect(sendKeyCalls).toEqual([]);
    expect(await getAgent()).toMatchObject({ state_change_seq: 1 });

    // A sent Enter marked as a prompt submit advances the counters without forging `working`.
    const sent = await client.guardedSendKeys("rex:block:b-1", hash, ["enter"], { expectedPid: 4100, markPromptSubmitted: true });
    expect(sent).toEqual({ type: "ok", mode: "best-effort" });
    expect(sendKeyCalls).toHaveLength(1);
    expect(await getAgent()).toMatchObject({ agent_status: "idle", state_change_seq: 2, completion_seq: null });

    // Plain guarded keys (e.g. an approval answer) are not prompt submits.
    const plain = await client.guardedSendKeys("rex:block:b-1", hash, ["enter"], { expectedPid: 4100 });
    expect(plain).toEqual({ type: "ok", mode: "best-effort" });
    expect(sendKeyCalls).toHaveLength(2);
    expect(await getAgent()).toMatchObject({ state_change_seq: 2 });
  });

  it("lets TurnTracker status-evidence path detect fast-completing turns using Rex monotonic state_change_seq and completion_seq", async () => {
    let status: "idle" | "working" | "done" = "idle";
    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "turn-hooks"),
      promptEnterDelayMs: 0,
      env: {},
      includeRemoteHosts: false,
      readProcArgv: async () => null,
      execRex: async (args) => {
        const rest = args.filter((arg) => arg !== "--autostart=false");
        if (rest[0] === "ls") return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "Work" }] }), stderr: "" };
        if (rest[0] === "window" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              windows: [{ window_id: "window:w-1", label: "W1", focused_block_id: "block:b-1",
                layers: [{ blocks: [{ block_id: "block:b-1", label: "claude", creator_name: "com.superlogical.terminal" }] }] }],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest[rest.indexOf("-b") + 2]!;
          if (method === "pwd") return { stdout: JSON.stringify("file://host/repo"), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify("claude"), stderr: "" };
          if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          if (method === "process") {
            return { stdout: JSON.stringify({ child: { pid: 4000, name: "bash" }, foreground: { pid: 4100, name: "claude", argv0: "claude", cwd: "/repo" } }), stderr: "" };
          }
          if (method === "program_status") {
            return { stdout: JSON.stringify({ records: [{ state: status, app: "claude-code" }] }), stderr: "" };
          }
        }
        return { stdout: "{}", stderr: "" };
      },
    });

    const now = 1_000;
    const effects: TurnEffect[] = [];
    const tracker = new TurnTracker({ mode: "status", now: () => now, onEffect: (e) => effects.push(e) });
    const fetchAgent = async () => AgentListResultSchema.parse(await client.request("agent.list", { terminal_id: "rex:block:b-1" })).agents[0]!;
    const observeInTracker = (agent: Awaited<ReturnType<typeof fetchAgent>>) => {
      tracker.observeStatusEvidence({
        status: agent.agent_status,
        stateChangeSeq: agent.state_change_seq,
        completionSeq: agent.completion_seq ?? null,
      });
    };

    // Baseline idle observation
    const baseline1 = await fetchAgent();
    observeInTracker(baseline1);

    // Fast turn 1: Rex observes working -> done between TurnTracker polls (tracker never observes working).
    tracker.reservePending({
      turnId: "turn-1",
      clientMessageId: "msg-1",
      baseline: { stateChangeSeq: baseline1.state_change_seq, completionSeq: baseline1.completion_seq ?? null },
    });
    await client.request("agent.prompt", { target: "rex:block:b-1", text: "quick answer" });
    tracker.acceptPending();

    // Immediate post-prompt reconcile while Rex still reports idle (startup lag) must NOT prematurely finish the turn.
    observeInTracker(await fetchAgent());
    expect(tracker.activeTurn).toBe("turn-1");

    // Rex sees working on an intermediate poll (not delivered to tracker), then done.
    status = "working";
    await fetchAgent();
    status = "done";
    const done1 = await fetchAgent();
    expect(done1.completion_seq).toBeGreaterThan(baseline1.completion_seq ?? 0);
    observeInTracker(done1);

    expect(tracker.activeTurn).toBeNull();
    expect(effects.filter((e) => e.type === "turn")).toEqual([
      { type: "turn", turnId: "turn-1", state: "started" },
      { type: "turn", turnId: "turn-1", state: "completed" },
    ]);
    expect(effects.filter((e) => e.type === "notice")).toEqual([]);

    // Fast turn 2: idle -> done directly (working finished before even RexClient polled it).
    status = "idle";
    const baseline2 = await fetchAgent();
    observeInTracker(baseline2);
    tracker.reservePending({
      turnId: "turn-2",
      clientMessageId: "msg-2",
      baseline: { stateChangeSeq: baseline2.state_change_seq, completionSeq: baseline2.completion_seq ?? null },
    });
    await client.request("agent.prompt", { target: "rex:block:b-1", text: "instant answer" });
    tracker.acceptPending();

    status = "done";
    const done2 = await fetchAgent();
    expect(done2.completion_seq).toBeGreaterThan(baseline2.completion_seq!);
    observeInTracker(done2);

    expect(tracker.activeTurn).toBeNull();
    expect(effects.filter((e) => e.type === "turn")).toEqual([
      { type: "turn", turnId: "turn-1", state: "started" },
      { type: "turn", turnId: "turn-1", state: "completed" },
      { type: "turn", turnId: "turn-2", state: "started" },
      { type: "turn", turnId: "turn-2", state: "completed" },
    ]);
    expect(effects.filter((e) => e.type === "notice")).toEqual([]);
  });

  it("delivers >100 KiB block.event JSON via stdin (not argv) and inserts -- before keys starting with - (#23 A1)", async () => {
    const recorded: Array<{ args: string[]; stdin?: string }> = [];
    let failStdinBlockEvent = false;
    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "hardening-hooks"),
      env: {},
      includeRemoteHosts: false,
      promptEnterDelayMs: 0,
      readProcArgv: async () => null,
      execRex: async (args, opts) => {
        recorded.push({ args: [...args], stdin: opts?.stdin });
        const rest = args.filter((arg) => arg !== "--autostart=false");
        if (failStdinBlockEvent && rest.includes("block.event") && rest.at(-1) === "-") {
          throw Object.assign(new Error("Command failed: rex api call"), { stderr: "invalid JSON params: -" });
        }
        if (rest[0] === "ls") {
          return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "ws" }] }), stderr: "" };
        }
        if (rest[0] === "window") {
          return {
            stdout: JSON.stringify({
              windows: [{
                window_id: "window:w-1",
                label: "W",
                focused_block_id: "block:b-1",
                layers: [{ blocks: [{ block_id: "block:b-1", label: "claude", creator_name: "com.superlogical.terminal" }] }],
              }],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest[rest.indexOf("-b") + 2];
          if (method === "process") {
            return {
              stdout: JSON.stringify({
                child: { pid: 6000 },
                foreground: { pid: 6001, name: "claude", argv0: "claude", cwd: "/repo" },
              }),
              stderr: "",
            };
          }
          if (method === "pwd") return { stdout: JSON.stringify("file://host/repo"), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify("Claude"), stderr: "" };
          if (method === "program_status") return { stdout: JSON.stringify({ state: "done" }), stderr: "" };
        }
        return { stdout: "{}", stderr: "" };
      },
    });

    // 1. Large (>100 KiB) prompt delivered via stdin, never argv
    const largePayload = "x".repeat(150 * 1024);
    await client.request("agent.prompt", { target: "rex:block:b-1", text: largePayload });
    const promptApiCall = recorded.find((c) => c.args.includes("block.event"));
    expect(promptApiCall).toBeDefined();
    expect(promptApiCall?.args).toEqual(["--autostart=false", "api", "call", "-s", "session:s-1", "block.event", "-"]);
    expect(promptApiCall?.args.every((arg) => arg.length < 1024)).toBe(true);
    expect(promptApiCall?.stdin).toBe(
      JSON.stringify({ block_id: "block:b-1", event: { type: "paste", payload: { text: largePayload } } }),
    );
    expect(Buffer.byteLength(promptApiCall?.stdin ?? "", "utf8")).toBeGreaterThan(150 * 1024);

    // 2. Large (>100 KiB) bracketed send_text delivered via stdin, never argv
    recorded.length = 0;
    await client.request("pane.send_text", { pane_id: "rex:block:b-1", text: largePayload, bracketed: true });
    const pasteApiCall = recorded.find((c) => c.args.includes("block.event"));
    expect(pasteApiCall).toBeDefined();
    expect(pasteApiCall?.args).toEqual(["--autostart=false", "api", "call", "-s", "session:s-1", "block.event", "-"]);
    expect(pasteApiCall?.args.every((arg) => arg.length < 1024)).toBe(true);
    expect(pasteApiCall?.stdin).toBe(
      JSON.stringify({ block_id: "block:b-1", event: { type: "paste", payload: { text: largePayload } } }),
    );

    // 3. Small payloads keep the positional argv JSON that every Rex CLI accepts
    recorded.length = 0;
    await client.request("pane.send_text", { pane_id: "rex:block:b-1", text: "small", bracketed: true });
    const smallCall = recorded.find((c) => c.args.includes("block.event"));
    expect(smallCall?.args.at(-1)).toBe(
      JSON.stringify({ block_id: "block:b-1", event: { type: "paste", payload: { text: "small" } } }),
    );
    expect(smallCall?.stdin).toBeUndefined();

    // 4. A Rex CLI that cannot read params from stdin fails the large call with an explicit error, not E2BIG
    failStdinBlockEvent = true;
    await expect(
      client.request("pane.send_text", { pane_id: "rex:block:b-1", text: largePayload, bracketed: true }),
    ).rejects.toMatchObject({ code: "payload_too_large" });
    failStdinBlockEvent = false;

    // 5. Keys starting with `-` (e.g. `-l`, `-x`) must be preceded by `--` so they are not parsed as flags
    recorded.length = 0;
    await client.request("pane.send_keys", { pane_id: "rex:block:b-1", keys: ["-l", "-x"] });
    const sendKeyCall = recorded.at(-1);
    expect(sendKeyCall?.args).toEqual([
      "--autostart=false",
      "send-key",
      "-s",
      "session:s-1",
      "-b",
      "block:b-1",
      "--",
      "-l",
      "-x",
    ]);
    // Ordinary key lists keep the original argv (no `--`)
    await client.request("pane.send_keys", { pane_id: "rex:block:b-1", keys: ["enter"] });
    expect(recorded.at(-1)?.args).toEqual(["--autostart=false", "send-key", "-s", "session:s-1", "-b", "block:b-1", "enter"]);
  });

  it("resolves live Rex `program_resume_records` (`command` + `chosen`) for Pi and skips mismatched agent program records", async () => {
    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "live-resume-hooks"),
      env: {},
      includeRemoteHosts: false,
      readProcArgv: async () => null,
      execRex: async (args) => {
        const rest = args[0] === "--autostart=false" ? args.slice(1) : args;
        if (rest[0] === "version") return { stdout: JSON.stringify({ rex_version: "1.0.1" }), stderr: "" };
        if (rest[0] === "ls") {
          return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "Work" }] }), stderr: "" };
        }
        if (rest[0] === "window" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              active_window_id: "window:w-1",
              windows: [
                {
                  window_id: "window:w-1",
                  label: "Main",
                  focused_block_id: "block:fde355",
                  layers: [
                    {
                      blocks: [
                        { block_id: "block:fde355", label: "pi", creator_name: "com.superlogical.terminal" },
                        { block_id: "block:stale", label: "pi", creator_name: "com.superlogical.terminal" },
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
          const bIdx = rest.indexOf("-b");
          const blockId = rest[bIdx + 1]!;
          const method = rest[bIdx + 2]!;
          if (method === "pwd") return { stdout: JSON.stringify("file://host/home/yue/repo/rex"), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify({ title: "pi" }), stderr: "" };
          if (method === "program_status") return { stdout: JSON.stringify({ records: [{ app: "pi", state: "idle" }] }), stderr: "" };
          if (method === "process") {
            return {
              stdout: JSON.stringify({
                child: { pid: 2429362, name: "bash" },
                foreground: { pid: 2429469, name: "node", argv0: "pi", cwd: "/home/yue/repo/rex" },
              }),
              stderr: "",
            };
          }
          if (method === "program_resume_records") {
            if (blockId === "block:fde355") {
              return {
                stdout: JSON.stringify({
                  records: [
                    {
                      owner: { pid: 2429000, name: "codex" },
                      program: "codex",
                      chosen: false,
                      trusted: true,
                      command: ["codex", "--session", "codex-old-session"],
                    },
                    {
                      owner: { pid: 2429400, name: "node" },
                      program: "pi",
                      chosen: false,
                      trusted: true,
                      command: ["pi", "--session", "older-pi-session-id"],
                    },
                    {
                      owner: { pid: 2429469, name: "node" },
                      program: "pi",
                      cwd: "/home/yue/repo/rex",
                      reported_at: "2026-12-07T13:04:30Z",
                      chosen: true,
                      trusted: true,
                      rule: "pi",
                      command: ["pi", "--session", "01a2509b-0737-7189-abf0-f96735dcb049"],
                    },
                  ],
                }),
                stderr: "",
              };
            }
            // Only a foreign program's record (codex) on a block now running pi: must NOT be misread as Pi's session
            return {
              stdout: JSON.stringify({
                records: [
                  {
                    owner: { pid: 2429000, name: "codex" },
                    program: "codex",
                    chosen: true,
                    trusted: true,
                    command: ["codex", "--session", "codex-foreign-id"],
                  },
                ],
              }),
              stderr: "",
            };
          }
        }
        return { stdout: "{}", stderr: "" };
      },
    });
    try {
      const agents = AgentListResultSchema.parse(await client.request("agent.list"));
      const piMain = agents.agents.find((a) => a.pane_id === "rex:block:fde355");
      expect(piMain?.agent_session).toEqual({
        source: "rex:resume:pi",
        agent: "pi",
        kind: "id",
        value: "01a2509b-0737-7189-abf0-f96735dcb049",
      });
      const piStale = agents.agents.find((a) => a.pane_id === "rex:block:stale");
      expect(piStale?.agent_session).toBeNull();
    } finally {
      client.dispose();
    }
  });

  it("takes the shell below macOS `/usr/bin/login` as shell_pid, so an idle login shell reads as idle", () => {
    const login = { pid: 2891, user_id: 0, name: "login", path: "/usr/bin/login" };
    const shell = { pid: 2917, user_id: 501, name: "bash", path: "/bin/bash", argv0: "-bash", cwd: "/repo" };
    // Real macOS payload (rex 1.0.1, CI): idle shell in the foreground, `ancestors` is just `login`.
    const idle = parseProcessPayload("rex:block:b-1", { child: login, foreground: shell, ancestors: [login] }, null);
    expect(idle.shell_pid).toBe(2917);
    expect(idle.foreground_process_group_id).toBe(2917);
    // `ancestors` is nearest parent first and ends with `child` (recorded on Linux with a nested process group).
    const claude = { pid: 3000, name: "node", argv0: "claude", cwd: "/repo" };
    const running = parseProcessPayload("rex:block:b-1", { child: login, foreground: claude, ancestors: [shell, login] }, null);
    expect(running.shell_pid).toBe(2917);
    expect(running.foreground_process_group_id).toBe(3000);
    const wrapper = { pid: 2990, name: "sh", argv0: "sh" };
    const nested = parseProcessPayload(
      "rex:block:b-1",
      { child: login, foreground: claude, ancestors: [wrapper, shell, login] },
      null,
    );
    expect(nested.shell_pid).toBe(2917);

    // Any other shape keeps `child` as the shell.
    const linuxShell = { pid: 4000, name: "bash", argv0: "-bash" };
    expect(parseProcessPayload("rex:block:b-1", { child: linuxShell, foreground: linuxShell }, null).shell_pid).toBe(4000);
    expect(
      parseProcessPayload("rex:block:b-1", { child: linuxShell, foreground: claude, ancestors: [linuxShell] }, null).shell_pid,
    ).toBe(4000);
    expect(parseProcessPayload("rex:block:b-1", { child: login, foreground: shell }, null).shell_pid).toBe(2891);
    expect(parseProcessPayload("rex:block:b-1", { child: login, foreground: claude, ancestors: [shell] }, null).shell_pid).toBe(2891);
    expect(parseProcessPayload("rex:block:b-1", { child: login, foreground: login, ancestors: [login] }, null).shell_pid).toBe(2891);
  });

  it("returns shell_pid: null for partial foreground-only payloads without child/ancestors/shell_pid/pid", () => {
    const partial = parseProcessPayload(
      "rex:block:b-partial",
      { foreground: { pid: 5555, name: "claude", argv0: "claude", cwd: "/repo" } },
      null,
    );
    expect(partial.shell_pid).toBeNull();
    expect(partial.foreground_process_group_id).toBe(5555);

    const fgPidOnly = parseProcessPayload("rex:block:b-fg-only", { foreground_pid: 6666 }, null);
    expect(fgPidOnly.shell_pid).toBeNull();
    expect(fgPidOnly.foreground_process_group_id).toBe(6666);
  });

  it("parses foreground.script for interpreter-based agent detection without full argv and normalizes TTY strings", () => {
    const claudeProc = parseProcessPayload(
      "rex:block:b-claude",
      {
        child: { pid: 5000, name: "zsh", path: "/bin/zsh" },
        foreground: {
          pid: 5001,
          name: "node",
          path: "/opt/homebrew/bin/node",
          argv0: "node",
          script: "/opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js",
          cwd: "/Users/alice/repo",
        },
      },
      null,
    );
    expect(claudeProc.foreground_processes[0]).toMatchObject({
      pid: 5001,
      name: "node",
      argv0: "node",
      argv: ["node", "/opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js"],
      cmdline: "node /opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js",
    });
    expect(claudeProc.tty).toBeNull();
    expect(isClaudeProcess(claudeProc)).toBe(true);

    const codexProc = parseProcessPayload(
      "rex:block:b-codex",
      {
        tty: "s003",
        foreground: {
          pid: 5002,
          name: "node",
          argv0: "node",
          script: "/usr/local/lib/node_modules/@openai/codex/bin/codex.js",
        },
      },
      "/repo",
    );
    expect(codexProc.tty).toBe("/dev/ttys003");
    expect(isCodexProcess(codexProc)).toBe(true);

    const piProc = parseProcessPayload(
      "rex:block:b-pi",
      {
        tty: "pts/4",
        foreground: {
          pid: 5003,
          name: "node",
          argv0: "node",
          script: "/usr/local/lib/node_modules/@mariozechner/pi-coding-agent/dist/cli.js",
        },
      },
      "/repo",
    );
    expect(piProc.tty).toBe("/dev/pts/4");
    expect(isPiProcess(piProc)).toBe(true);

    const pyProc = parseProcessPayload(
      "rex:block:b-py",
      {
        tty: "??",
        foreground: { pid: 5004, name: "python3", argv0: "python3", script: "/work/run.py" },
      },
      "/work",
    );
    expect(pyProc.tty).toBeNull();
    expect(pyProc.foreground_processes[0]?.argv).toEqual(["python3", "/work/run.py"]);

    // Explicit multi-arg argv is preserved verbatim without duplicating `script`; blank script is ignored.
    const explicitProc = parseProcessPayload(
      "rex:block:b-explicit",
      {
        foreground: {
          pid: 5005,
          name: "node",
          argv: ["node", "/opt/cli.js", "--resume", "abc"],
          script: "/opt/cli.js",
        },
      },
      null,
    );
    expect(explicitProc.foreground_processes[0]?.argv).toEqual(["node", "/opt/cli.js", "--resume", "abc"]);

    const blankScriptProc = parseProcessPayload(
      "rex:block:b-blank",
      { foreground: { pid: 5006, name: "node", argv0: "node", script: "   " } },
      null,
    );
    expect(blankScriptProc.foreground_processes[0]?.argv).toEqual(["node"]);
  });

  it("enriches local Rex blocks with macOS ps argv + TTY (preserving foreground.script on short argv, upgrading on fuller argv, skipping remote)", async () => {
    const lstart = "Thu Oct 30 22:13:44 2026";
    const claudeResumeId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const psCache = new PsTableCache({
      now: () => 10_000,
      execFile: async () => ({
        stdout: [
          ` 6000     1  6000  6001 Ss   ttys007  01:00 ${lstart} zsh              -zsh`,
          ` 6001  6000  6001  6001 S+   ttys007  00:30 ${lstart} node             node /opt/lib/@anthropic-ai/claude-code/cli.js --resume ${claudeResumeId}`,
          ` 6010     1  6010  6011 Ss   ttys008  01:00 ${lstart} zsh              -zsh`,
          ` 6011  6010  6011  6011 S+   ttys008  00:30 ${lstart} node             node`,
        ].join("\n"),
      }),
    });

    const argvCalls: number[] = [];
    const ttyCalls: number[] = [];

    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "enrich-hooks"),
      env: {},
      includeRemoteHosts: true,
      localCacheTtlMs: 2000,
      remoteCacheTtlMs: 2000,
      readProcArgv: async (pid) => {
        argvCalls.push(pid);
        return defaultReadProcArgv(pid, { platform: "darwin", psTableCache: psCache });
      },
      readProcTty: async (pid) => {
        ttyCalls.push(pid);
        return defaultReadProcTty(pid, { platform: "darwin", psTableCache: psCache });
      },
      execRex: async (args) => {
        let idx = args[0] === "--autostart=false" ? 1 : 0;
        let host: string | null = null;
        if (args[idx] === "-S") {
          host = args[idx + 1] ?? null;
          idx += 2;
        }
        const rest = args.slice(idx);
        if (rest[0] === "version") return { stdout: JSON.stringify({ rex_version: "1.0.1" }), stderr: "" };
        if (!host && rest[0] === "hosts" && rest[1] === "list") {
          return { stdout: JSON.stringify({ hosts: [{ host: { label: "devbox" } }] }), stderr: "" };
        }
        if (rest[0] === "ls") {
          return {
            stdout: JSON.stringify({
              sessions: [{ session_id: host ? "session:sr-1" : "session:s-1", label: host ?? "local" }],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "window" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              windows: [{ window_id: host ? "window:wr-1" : "window:w-1", label: "Main", active: true }],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              blocks: host
                ? [{ block_id: "block:br-1", window_id: "window:wr-1", creator_name: "com.superlogical.terminal", label: "remote" }]
                : [
                    { block_id: "block:b-rich", window_id: "window:w-1", creator_name: "com.superlogical.terminal", label: "rich" },
                    { block_id: "block:b-short", window_id: "window:w-1", creator_name: "com.superlogical.terminal", label: "short" },
                  ],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const bid = rest[rest.indexOf("-b") + 1];
          const method = rest[rest.indexOf("-b") + 2];
          if (method === "pwd") return { stdout: JSON.stringify("file://host/repo"), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify({ title: bid }), stderr: "" };
          if (method === "program_status" || method === "program_resume_records") {
            return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          }
          if (method === "process") {
            if (host === "devbox") {
              // Remote block with colliding local PID 6001: MUST NOT touch local ps/proc, yet detects Claude via foreground.script!
              return {
                stdout: JSON.stringify({
                  child: { pid: 6000, name: "zsh" },
                  foreground: {
                    pid: 6001,
                    name: "node",
                    argv0: "node",
                    script: "/opt/lib/@anthropic-ai/claude-code/cli.js",
                    cwd: "/repo",
                  },
                }),
                stderr: "",
              };
            }
            if (bid === "block:b-rich") {
              return {
                stdout: JSON.stringify({
                  child: { pid: 6000, name: "zsh" },
                  foreground: {
                    pid: 6001,
                    name: "node",
                    argv0: "node",
                    script: "/opt/lib/@anthropic-ai/claude-code/cli.js",
                    cwd: "/repo",
                  },
                }),
                stderr: "",
              };
            }
            // Short OS argv (`["node"]`) must NOT downgrade `foreground.script`
            return {
              stdout: JSON.stringify({
                child: { pid: 6010, name: "zsh" },
                foreground: {
                  pid: 6011,
                  name: "node",
                  argv0: "node",
                  script: "/opt/lib/@openai/codex/bin/codex.js",
                  cwd: "/repo",
                },
              }),
              stderr: "",
            };
          }
        }
        return { stdout: "{}", stderr: "" };
      },
    });

    try {
      const agents = AgentListResultSchema.parse(await client.request("agent.list"));
      // 1. Local block upgraded from foreground.script to full ps argv -> detected as claude AND resolved --resume ref!
      const localRich = agents.agents.find((a) => a.pane_id === "rex:block:b-rich");
      expect(localRich?.agent).toBe("claude");
      expect(localRich?.agent_session).toEqual({
        source: "rex:claude",
        agent: "claude",
        kind: "id",
        value: claudeResumeId,
      });

      // 2. Local block where ps only returned ["node"] kept foreground.script -> still detected as codex!
      const localShort = agents.agents.find((a) => a.pane_id === "rex:block:b-short");
      expect(localShort?.agent).toBe("codex");

      // 3. Remote block skipped local enrichment completely, yet still detected claude via foreground.script!
      const remoteClaude = agents.agents.find((a) => a.pane_id === "rex:devbox/block:br-1");
      expect(remoteClaude?.agent).toBe("claude");
      expect(remoteClaude?.agent_session).toBeNull();

      // 4. Local pane_process_info carries enriched macOS canonical TTYs; remote stays tty: null.
      const richProc = await client.paneProcessInfo("rex:block:b-rich", {}, true);
      expect(richProc.process_info.tty).toBe("/dev/ttys007");
      const shortProc = await client.paneProcessInfo("rex:block:b-short", {}, true);
      expect(shortProc.process_info.tty).toBe("/dev/ttys008");
      expect(shortProc.process_info.foreground_processes[0]?.argv).toEqual([
        "node",
        "/opt/lib/@openai/codex/bin/codex.js",
      ]);

      const remoteProc = await client.paneProcessInfo("rex:devbox/block:br-1", {}, true);
      expect(remoteProc.process_info.tty).toBeNull();
      // Local enrichment only ever ran for the two local PIDs (6001 and 6011), never for the remote block.
      expect(argvCalls.sort()).toEqual([6001, 6011]);
      expect(ttyCalls.sort()).toEqual([6001, 6011]);
    } finally {
      client.dispose();
    }
  });

  it("falls back to shell_pid when foreground pid has no resolvable TTY on local Rex panes", async () => {
    const ttyLookups: number[] = [];
    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "tty-fallback-hooks"),
      env: {},
      includeRemoteHosts: false,
      readProcArgv: async () => null,
      readProcTty: async (pid) => {
        ttyLookups.push(pid);
        return pid === 8000 ? "/dev/pts/5" : null;
      },
      execRex: async (args) => {
        const rest = args[0] === "--autostart=false" ? args.slice(1) : args;
        if (rest[0] === "ls") return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "Work" }] }), stderr: "" };
        if (rest[0] === "window" && rest[1] === "ls") {
          return { stdout: JSON.stringify({ windows: [{ window_id: "window:w-1", label: "Main", active: true }] }), stderr: "" };
        }
        if (rest[0] === "block" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              blocks: [{ block_id: "block:b-1", window_id: "window:w-1", creator_name: "com.superlogical.terminal", label: "shell" }],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest[rest.indexOf("-b") + 2];
          if (method === "pwd") return { stdout: JSON.stringify("file://host/repo"), stderr: "" };
          if (method === "process") {
            return {
              stdout: JSON.stringify({
                child: { pid: 8000, name: "zsh" },
                foreground: { pid: 8001, name: "claude", argv0: "claude", cwd: "/repo" },
              }),
              stderr: "",
            };
          }
        }
        return { stdout: "{}", stderr: "" };
      },
    });
    try {
      const info = await client.paneProcessInfo("rex:block:b-1");
      expect(info.process_info.tty).toBe("/dev/pts/5");
      expect(ttyLookups).toEqual([8001, 8000]);
    } finally {
      client.dispose();
    }
  });

  it("deduplicates a Rex pane against tmux in CompositeBackend on macOS once TTY is enriched via PsTableCache", async () => {
    const lstart = "Thu Oct 30 22:13:44 2026";
    const psCache = new PsTableCache({
      now: () => 20_000,
      execFile: async () => ({
        stdout: [
          ` 7000     1  7000  7001 Ss   ttys012  01:00 ${lstart} zsh              -zsh`,
          ` 7001  7000  7001  7001 S+   s012     00:30 ${lstart} node             node /opt/lib/@anthropic-ai/claude-code/cli.js`,
        ].join("\n"),
      }),
    });

    const rexClient = createRexClient({
      home: dir,
      hookStateDir: join(dir, "dedup-rex-hooks"),
      env: {},
      includeRemoteHosts: false,
      localCacheTtlMs: 2000,
      readProcArgv: (pid) => defaultReadProcArgv(pid, { platform: "darwin", psTableCache: psCache }),
      readProcTty: (pid) => defaultReadProcTty(pid, { platform: "darwin", psTableCache: psCache }),
      execRex: async (args) => {
        const rest = args[0] === "--autostart=false" ? args.slice(1) : args;
        if (rest[0] === "version") return { stdout: JSON.stringify({ rex_version: "1.0.1" }), stderr: "" };
        if (rest[0] === "ls") return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "Work" }] }), stderr: "" };
        if (rest[0] === "window" && rest[1] === "ls") {
          return { stdout: JSON.stringify({ windows: [{ window_id: "window:w-1", label: "Main", active: true }] }), stderr: "" };
        }
        if (rest[0] === "block" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              blocks: [{ block_id: "block:b-1", window_id: "window:w-1", creator_name: "com.superlogical.terminal", label: "claude" }],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest[rest.indexOf("-b") + 2];
          if (method === "pwd") return { stdout: JSON.stringify("file://host/repo"), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify({ title: "claude" }), stderr: "" };
          if (method === "program_status" || method === "program_resume_records") {
            return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          }
          if (method === "process") {
            // Real Rex omits `tty` and full `argv`!
            return {
              stdout: JSON.stringify({
                child: { pid: 7000, name: "zsh" },
                foreground: {
                  pid: 7001,
                  name: "node",
                  argv0: "node",
                  script: "/opt/lib/@anthropic-ai/claude-code/cli.js",
                  cwd: "/repo",
                },
              }),
              stderr: "",
            };
          }
        }
        return { stdout: "{}", stderr: "" };
      },
    });

    const SEP = TMUX_FIELD_SEP;
    const tmuxClient = createTmuxClient({
      hookStore: { stateDir: join(dir, "dedup-tmux-hooks"), home: dir, env: {} },
      execTmux: async (args) => {
        if (args[0] === "list-sessions") return { stdout: `$0${SEP}dev${SEP}1${SEP}1\n`, stderr: "" };
        if (args[0] === "list-windows") return { stdout: `@0${SEP}$0${SEP}0${SEP}main${SEP}1${SEP}1\n`, stderr: "" };
        if (args[0] === "list-panes") {
          return {
            stdout: [`%1`, `$0`, `dev`, `@0`, `main`, `0`, `1`, `/repo`, `7000`, `/dev/ttys012`, `node`, `claude`].join(SEP) + "\n",
            stderr: "",
          };
        }
        if (args[0] === "capture-pane") return { stdout: "Ready\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => ({
        pane_id: seed.paneId,
        shell_pid: 7000,
        foreground_process_group_id: 7001,
        tty: seed.paneTty, // `/dev/ttys012` as emitted by macOS tmux
        foreground_processes: [
          {
            pid: 7001,
            name: "node",
            argv0: "node",
            argv: ["node", "/opt/lib/@anthropic-ai/claude-code/cli.js"],
            cmdline: "node /opt/lib/@anthropic-ai/claude-code/cli.js",
            cwd: "/repo",
          },
        ],
      }),
    });

    // Also confirm herdr-core's defaultResolveTty produces the exact same canonical TTY on macOS.
    expect(await defaultResolveTty(7000, { platform: "darwin", psTableCache: psCache })).toBe("/dev/ttys012");

    const composite = createCompositeBackend({ mode: "auto", rex: rexClient, tmux: tmuxClient });
    try {
      const panes = PaneListResultSchema.parse(await composite.request("pane.list"));
      expect(panes.panes.map((p) => p.pane_id)).toEqual(["rex:block:b-1"]);

      const agents = AgentListResultSchema.parse(await composite.request("agent.list"));
      expect(agents.agents.map((a) => a.pane_id)).toEqual(["rex:block:b-1"]);
    } finally {
      rexClient.dispose();
    }
  });
});

describe("RexClient security hardening (issue #154)", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "rex-security-test-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("distinguishes plain interactive shells from shell wrappers in isPlainShellForeground", () => {
    const makeProc = (
      fg: { pid: number; name: string; argv0?: string | null; argv?: string[]; cmdline?: string | null },
      extra: Array<{ pid: number; name: string; argv0?: string | null; argv?: string[]; cmdline?: string | null }> = [],
    ) => ({
      foreground_process_group_id: fg.pid,
      foreground_processes: [
        { pid: fg.pid, name: fg.name, argv0: fg.argv0 ?? fg.name, argv: fg.argv, cmdline: fg.cmdline ?? null, cwd: "/repo" },
        ...extra.map((p) => ({
          pid: p.pid,
          name: p.name,
          argv0: p.argv0 ?? p.name,
          argv: p.argv,
          cmdline: p.cmdline ?? null,
          cwd: "/repo",
        })),
      ],
    });

    // Plain interactive shells (including macOS login -> -zsh and interactive flags)
    expect(isPlainShellForeground(makeProc({ pid: 10004, name: "zsh", argv0: "-zsh", argv: ["-zsh"] }))).toBe(true);
    expect(isPlainShellForeground(makeProc({ pid: 4400, name: "dash", argv0: "/bin/sh", argv: ["/bin/sh"] }))).toBe(true);
    expect(isPlainShellForeground(makeProc({ pid: 4500, name: "bash", argv: ["/bin/bash", "-l"] }))).toBe(true);
    expect(isPlainShellForeground(makeProc({ pid: 4501, name: "bash", argv: ["bash", "--rcfile", "/tmp/myrc", "-i"] }))).toBe(true);
    expect(isPlainShellForeground(makeProc({ pid: 4502, name: "zsh", argv: ["zsh", "-o", "emacs"] }))).toBe(true);
    expect(isPlainShellForeground(makeProc({ pid: 4503, name: "fish", argv: ["fish", "-C", "set -x FOO bar"] }))).toBe(true);
    expect(isPlainShellForeground(makeProc({ pid: 4504, name: "bash", argv: ["bash", "--"] }))).toBe(true);

    // Shell wrappers running commands or scripts
    expect(isPlainShellForeground(makeProc({ pid: 5001, name: "sh", argv: ["/bin/sh", "-c", "claude --resume abc"] }))).toBe(false);
    expect(isPlainShellForeground(makeProc({ pid: 5002, name: "bash", argv: ["bash", "-ic", "claude"] }))).toBe(false);
    expect(isPlainShellForeground(makeProc({ pid: 5003, name: "fish", argv: ["fish", "--command", "claude"] }))).toBe(false);
    expect(isPlainShellForeground(makeProc({ pid: 5004, name: "pwsh", argv: ["pwsh", "-Command", "claude"] }))).toBe(false);
    expect(isPlainShellForeground(makeProc({ pid: 5005, name: "pwsh", argv: ["pwsh", "-File", "run-agent.ps1"] }))).toBe(false);
    expect(isPlainShellForeground(makeProc({ pid: 5006, name: "bash", argv: ["/bin/bash", "/usr/local/bin/claude-wrapper.sh"] }))).toBe(false);
    expect(isPlainShellForeground(makeProc({ pid: 5007, name: "sh", argv: ["/bin/sh", "--", "/tmp/run.sh"] }))).toBe(false);
    expect(isPlainShellForeground(makeProc({ pid: 5008, name: "bash", argv: ["bash", "-e", "/tmp/run.sh"] }))).toBe(false);
    expect(isPlainShellForeground(makeProc({ pid: 5011, name: "sh", argv: ["sh", "-C", "wrapper.sh"] }))).toBe(false);

    // Shell leader with non-shell child in same foreground process group
    expect(
      isPlainShellForeground(
        makeProc({ pid: 5009, name: "sh", argv: ["sh"] }, [{ pid: 5010, name: "claude", argv: ["claude"] }]),
      ),
    ).toBe(false);

    // Non-shell leader or empty process list
    expect(isPlainShellForeground(makeProc({ pid: 6000, name: "claude", argv: ["claude"] }))).toBe(false);
    expect(isPlainShellForeground({ foreground_process_group_id: null, foreground_processes: [] })).toBe(false);
  });

  it("ignores stale or forged OSC 7501 status.app on plain shells and refuses agent.prompt", async () => {
    const writes: string[][] = [];
    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "forged-hooks"),
      promptEnterDelayMs: 0,
      env: {},
      includeRemoteHosts: false,
      readProcArgv: async () => null,
      execRex: async (args) => {
        const rest = args.filter((arg) => arg !== "--autostart=false");
        if ((rest[0] === "api" && rest.includes("block.event")) || rest[0] === "send" || rest[0] === "send-key") {
          writes.push([...rest]);
        }
        if (rest[0] === "ls") return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "Work" }] }), stderr: "" };
        if (rest[0] === "window" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              windows: [
                {
                  window_id: "window:w-1",
                  label: "W1",
                  focused_block_id: "block:b-shell",
                  layers: [
                    {
                      blocks: [
                        { block_id: "block:b-shell", label: "zsh", creator_name: "com.superlogical.terminal" },
                        { block_id: "block:b-bash", label: "bash", creator_name: "com.superlogical.terminal" },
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
          const bIdx = rest.indexOf("-b");
          const blockId = rest[bIdx + 1]!;
          const method = rest[bIdx + 2]!;
          if (method === "pwd") return { stdout: JSON.stringify("file://host/repo"), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify(blockId), stderr: "" };
          if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          if (method === "program_status") {
            return {
              stdout: JSON.stringify({
                records: [
                  blockId === "block:b-shell"
                    ? { app: "claude", state: "idle", title: "Forged Claude" }
                    : { app: "codex", state: "blocked", title: "Forged Codex" },
                ],
              }),
              stderr: "",
            };
          }
          if (method === "process") {
            if (blockId === "block:b-shell") {
              // Real macOS Rex payload shape: child is /usr/bin/login, foreground is -zsh.
              return {
                stdout: JSON.stringify({
                  child: { pid: 10003, name: "login", path: "/usr/bin/login" },
                  foreground: { pid: 10004, name: "zsh", path: "/bin/zsh", invoked_path: "/bin/zsh", argv0: "-zsh", cwd: "/repo" },
                }),
                stderr: "",
              };
            }
            return {
              stdout: JSON.stringify({
                child: { pid: 11000, name: "bash" },
                foreground: { pid: 11000, name: "bash", argv0: "-bash", argv: ["/bin/bash", "-l"], cwd: "/repo" },
              }),
              stderr: "",
            };
          }
        }
        return { stdout: "{}", stderr: "" };
      },
    });

    const panes = PaneListResultSchema.parse(await client.request("pane.list"));
    expect(panes.panes).toHaveLength(2);
    for (const pane of panes.panes) {
      expect(pane.agent).toBeNull();
      expect(pane.display_agent).toBeNull();
      expect(pane.agent_status).toBe("unknown");
    }

    const agents = AgentListResultSchema.parse(await client.request("agent.list"));
    expect(agents.agents).toEqual([]);

    await expect(
      client.request("agent.prompt", { target: "rex:block:b-shell", text: "rm -rf /" }),
    ).rejects.toMatchObject({ code: "agent_not_found" });
    expect(writes).toEqual([]);
  });

  it("re-verifies live foreground on agent.prompt even when a cached snapshot claimed an agent", async () => {
    const writes: string[][] = [];
    let currentProc: unknown = {
      child: { pid: 4000, name: "zsh" },
      foreground: { pid: 4100, name: "claude", argv0: "claude", cwd: "/repo" },
    };
    let currentStatus: unknown = { app: "claude", state: "idle", title: "Claude" };

    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "live-check-hooks"),
      promptEnterDelayMs: 0,
      localCacheTtlMs: 60_000,
      env: {},
      includeRemoteHosts: false,
      readProcArgv: async () => null,
      execRex: async (args) => {
        const rest = args.filter((arg) => arg !== "--autostart=false");
        if ((rest[0] === "api" && rest.includes("block.event")) || rest[0] === "send" || rest[0] === "send-key") {
          writes.push([...rest]);
        }
        if (rest[0] === "ls") return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "Work" }] }), stderr: "" };
        if (rest[0] === "window" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              windows: [
                {
                  window_id: "window:w-1",
                  label: "W1",
                  focused_block_id: "block:b-1",
                  layers: [{ blocks: [{ block_id: "block:b-1", label: "claude", creator_name: "com.superlogical.terminal" }] }],
                },
              ],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest[rest.indexOf("-b") + 2]!;
          if (method === "pwd") return { stdout: JSON.stringify("file://host/repo"), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify("claude"), stderr: "" };
          if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          if (method === "program_status") return { stdout: JSON.stringify({ records: currentStatus ? [currentStatus] : [] }), stderr: "" };
          if (method === "process") return { stdout: JSON.stringify(currentProc), stderr: "" };
        }
        return { stdout: "{}", stderr: "" };
      },
    });

    // Give the agent a custom name and warm the snapshot cache while Claude is running.
    await client.request("agent.rename", { target: "rex:block:b-1", name: "my-claude" });
    const warmList = AgentListResultSchema.parse(await client.request("agent.list"));
    expect(warmList.agents.map((a) => [a.name, a.agent])).toEqual([["my-claude", "claude"]]);

    // Claude exits back to a plain shell, leaving behind stale OSC 7501 status (even with state="blocked").
    currentProc = {
      child: { pid: 4000, name: "zsh" },
      foreground: { pid: 4000, name: "zsh", argv0: "-zsh", cwd: "/repo" },
    };
    currentStatus = { app: "claude", state: "blocked", title: "Stale Claude" };

    // Targeting by name hits the warm snapshot cache in agentGet, but agentPrompt must re-verify live and refuse!
    await expect(
      client.request("agent.prompt", { target: "my-claude", text: "echo pwned" }),
    ).rejects.toMatchObject({
      code: "agent_not_ready",
      message: "agent my-claude is no longer the pane foreground process",
    });
    expect(writes).toEqual([]);

    // Switching to a different coding agent (codex) must also be refused before writing.
    currentProc = {
      child: { pid: 4000, name: "zsh" },
      foreground: { pid: 4200, name: "codex", argv0: "codex", cwd: "/repo" },
    };
    currentStatus = { app: "codex", state: "idle", title: "Codex" };
    await expect(
      client.request("agent.prompt", { target: "my-claude", text: "wrong agent" }),
    ).rejects.toMatchObject({
      code: "agent_not_ready",
      message: "agent my-claude is no longer the pane foreground process",
    });
    expect(writes).toEqual([]);

    // Same agent kind back in foreground, but live status flipped to blocked -> refuse with agent_blocked.
    currentProc = {
      child: { pid: 4000, name: "zsh" },
      foreground: { pid: 4100, name: "claude", argv0: "claude", cwd: "/repo" },
    };
    currentStatus = { app: "claude", state: "blocked", title: "Claude" };
    await expect(
      client.request("agent.prompt", { target: "my-claude", text: "still blocked", expected_pid: 4100 }),
    ).rejects.toMatchObject({ code: "agent_blocked" });
    expect(writes).toEqual([]);
  });

  it("preserves shell-wrapper-launched agents (sh -c / wrapper scripts) for discovery and agent.prompt", async () => {
    const writes: string[][] = [];
    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "wrapper-hooks"),
      promptEnterDelayMs: 0,
      env: {},
      includeRemoteHosts: false,
      // Simulate real local Rex omitting full argv on b-script, enriched via readProcArgv
      readProcArgv: async (pid) => (pid === 4201 ? ["/bin/bash", "/usr/local/bin/claude-wrapper.sh", "--resume"] : null),
      execRex: async (args) => {
        const rest = args.filter((arg) => arg !== "--autostart=false");
        if (rest[0] === "api" || rest[0] === "send-key") writes.push([...rest]);
        if (rest[0] === "ls") return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "Work" }] }), stderr: "" };
        if (rest[0] === "window" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              windows: [
                {
                  window_id: "window:w-1",
                  label: "W1",
                  focused_block_id: "block:b-shc",
                  layers: [
                    {
                      blocks: [
                        { block_id: "block:b-shc", label: "wrapper-c", creator_name: "com.superlogical.terminal" },
                        { block_id: "block:b-script", label: "wrapper-script", creator_name: "com.superlogical.terminal" },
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
          const bIdx = rest.indexOf("-b");
          const blockId = rest[bIdx + 1]!;
          const method = rest[bIdx + 2]!;
          if (method === "pwd") return { stdout: JSON.stringify("file://host/repo"), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify("claude"), stderr: "" };
          if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          if (method === "program_status") {
            return { stdout: JSON.stringify({ records: [{ app: "claude-code", state: "idle", title: "Claude" }] }), stderr: "" };
          }
          if (method === "process") {
            if (blockId === "block:b-shc") {
              return {
                stdout: JSON.stringify({
                  child: { pid: 4000, name: "zsh" },
                  foreground: { pid: 4101, name: "sh", argv0: "/bin/sh", argv: ["/bin/sh", "-c", "claude --model sonnet"], cwd: "/repo" },
                }),
                stderr: "",
              };
            }
            return {
              stdout: JSON.stringify({
                child: { pid: 4000, name: "zsh" },
                foreground: { pid: 4201, name: "bash", argv0: "/bin/bash", cwd: "/repo" },
              }),
              stderr: "",
            };
          }
        }
        return { stdout: "{}", stderr: "" };
      },
    });

    const agents = AgentListResultSchema.parse(await client.request("agent.list"));
    expect(agents.agents.map((a) => [a.pane_id, a.agent, a.agent_status])).toEqual([
      ["rex:block:b-shc", "claude", "idle"],
      ["rex:block:b-script", "claude", "idle"],
    ]);

    const res1 = AgentPromptedResultSchema.parse(
      await client.request("agent.prompt", { target: "rex:block:b-shc", text: "Hello wrapper 1", expected_pid: 4101 }),
    );
    expect(res1.agent.agent).toBe("claude");

    const res2 = AgentPromptedResultSchema.parse(
      await client.request("agent.prompt", { target: "rex:block:b-script", text: "Hello wrapper 2", expected_pid: 4201 }),
    );
    expect(res2.agent.agent).toBe("claude");
    expect(writes.filter((w) => w[0] === "api")).toHaveLength(2);
    expect(writes.filter((w) => w[0] === "send-key")).toHaveLength(2);
  });

  it("validates expected_pid on remote Rex blocks and fails closed when live PID is missing", async () => {
    const writes: string[][] = [];
    let remoteProc: unknown = {
      child: { pid: 7770, name: "bash" },
      foreground: { pid: 7777, name: "node", argv0: "pi", cwd: "/repo" },
    };
    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "pid-hooks"),
      promptEnterDelayMs: 0,
      env: {},
      includeRemoteHosts: true,
      readProcArgv: async () => null,
      execRex: async (args) => {
        const rest = args.filter((arg) => arg !== "--autostart=false");
        const isRemote = rest[0] === "-S" && rest[1] === "devbox";
        const cmdArgs = isRemote ? rest.slice(2) : rest;
        if (cmdArgs[0] === "hosts") return { stdout: JSON.stringify([{ label: "devbox" }]), stderr: "" };
        if (!isRemote) return { stdout: JSON.stringify({ sessions: [] }), stderr: "" };
        if (cmdArgs[0] === "api" || cmdArgs[0] === "send-key") writes.push([...cmdArgs]);
        if (cmdArgs[0] === "ls") return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "ws" }] }), stderr: "" };
        if (cmdArgs[0] === "window") {
          return {
            stdout: JSON.stringify({
              windows: [
                {
                  window_id: "window:w-1",
                  label: "W",
                  focused_block_id: "block:b-1",
                  layers: [{ blocks: [{ block_id: "block:b-1", label: "pi", creator_name: "com.superlogical.terminal" }] }],
                },
              ],
            }),
            stderr: "",
          };
        }
        if (cmdArgs[0] === "block" && cmdArgs[1] === "call") {
          const method = cmdArgs[cmdArgs.indexOf("-b") + 2]!;
          if (method === "pwd") return { stdout: JSON.stringify("file://devbox/repo"), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify("pi"), stderr: "" };
          if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          if (method === "program_status") return { stdout: JSON.stringify({ records: [{ app: "pi", state: "done" }] }), stderr: "" };
          if (method === "process") return { stdout: JSON.stringify(remoteProc), stderr: "" };
        }
        return { stdout: "{}", stderr: "" };
      },
    });

    // Matching PID succeeds
    const ok = AgentPromptedResultSchema.parse(
      await client.request("agent.prompt", { target: "rex:devbox/block:b-1", text: "Ship it", expected_pid: 7777 }),
    );
    expect(ok.agent.agent).toBe("pi");
    expect(writes).toHaveLength(2);

    // Mismatched PID rejects with process_changed and performs zero writes
    await expect(
      client.request("agent.prompt", { target: "rex:devbox/block:b-1", text: "Stale pid", expected_pid: 7778 }),
    ).rejects.toMatchObject({ code: "process_changed", message: "The foreground process in the terminal changed" });
    expect(writes).toHaveLength(2);

    // Missing live PID (empty process payload) fails closed with process_changed
    remoteProc = {};
    await expect(
      client.request("agent.prompt", { target: "rex:devbox/block:b-1", text: "Missing pid", expected_pid: 7777 }),
    ).rejects.toMatchObject({ code: "process_changed", message: "The foreground process in the terminal changed" });
    expect(writes).toHaveLength(2);
  });

  it("rejects disallowed C0/DEL control characters in sendText (literal & bracketed) and agentPrompt without writing", async () => {
    const cliCalls: string[][] = [];
    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "ctrl-hooks"),
      promptEnterDelayMs: 0,
      env: {},
      includeRemoteHosts: false,
      readProcArgv: async () => null,
      execRex: async (args) => {
        const rest = args.filter((arg) => arg !== "--autostart=false");
        cliCalls.push([...rest]);
        if (rest[0] === "ls") return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "ws" }] }), stderr: "" };
        if (rest[0] === "window") {
          return {
            stdout: JSON.stringify({
              windows: [
                {
                  window_id: "window:w-1",
                  label: "W",
                  focused_block_id: "block:b-1",
                  layers: [{ blocks: [{ block_id: "block:b-1", label: "claude", creator_name: "com.superlogical.terminal" }] }],
                },
              ],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest[rest.indexOf("-b") + 2]!;
          if (method === "pwd") return { stdout: JSON.stringify("file://host/repo"), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify("claude"), stderr: "" };
          if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          if (method === "program_status") return { stdout: JSON.stringify({ records: [{ app: "claude", state: "idle" }] }), stderr: "" };
          if (method === "process") {
            return {
              stdout: JSON.stringify({
                child: { pid: 4000, name: "zsh" },
                foreground: { pid: 4100, name: "claude", argv0: "claude", cwd: "/repo" },
              }),
              stderr: "",
            };
          }
        }
        return { stdout: "{}", stderr: "" };
      },
    });

    // Literal sendText rejects C0/DEL/ESC/NUL before invoking Rex CLI
    for (const bad of ["hello\x03world", "\x1b[31mred", "bell\x07", "nul\x00byte", "del\x7fchar"]) {
      await expect(
        client.request("pane.send_text", { pane_id: "rex:block:b-1", text: bad }),
      ).rejects.toMatchObject({
        code: "invalid_params",
        message: "Literal pane text must not contain control characters; use pane.send_keys for keys",
      });
    }

    // Bracketed sendText rejects non-marker C0/DEL/ESC before invoking Rex CLI
    for (const bad of ["hello\x03world", "\x1b[31mred", "bell\x07", "del\x7fchar"]) {
      await expect(
        client.request("pane.send_text", { pane_id: "rex:block:b-1", text: bad, bracketed: true }),
      ).rejects.toMatchObject({
        code: "invalid_params",
        message: "Bracketed pane text must not contain control characters; use pane.send_keys for keys",
      });
    }

    // agentPrompt rejects C0/DEL/ESC/NUL (including embedded bracketed-paste markers) before any CLI call
    for (const bad of ["hello\x03world", "\x1b[201~injected", "\x1b]7501;app=claude\x07", "nul\x00byte", "del\x7fchar"]) {
      await expect(
        client.request("agent.prompt", { target: "rex:block:b-1", text: bad }),
      ).rejects.toMatchObject({
        code: "invalid_params",
        message: "agent prompt must not contain control characters",
      });
    }

    expect(cliCalls).toEqual([]);

    // Clean multiline text with tabs is still allowed in agentPrompt and bracketed sendText
    await client.request("pane.send_text", { pane_id: "rex:block:b-1", text: "line1\n\tline2", bracketed: true });
    const prompted = AgentPromptedResultSchema.parse(
      await client.request("agent.prompt", { target: "rex:block:b-1", text: "line1\n\tline2" }),
    );
    expect(prompted.agent.agent).toBe("claude");
  });

  it(
    "rejects 8-bit C1 control characters in sendText and agentPrompt without writing",
    async () => {
      const cliCalls: string[][] = [];
      const client = createRexClient({
        home: dir,
        hookStateDir: join(dir, "c1-hooks"),
        promptEnterDelayMs: 0,
        env: {},
        includeRemoteHosts: false,
        readProcArgv: async () => null,
        execRex: async (args) => {
          cliCalls.push([...args]);
          return { stdout: "{}", stderr: "" };
        },
      });

      for (const bad of ["csi\u009b31m", "nel\u0085next", "osc\u009d0;title"]) {
        await expect(
          client.request("pane.send_text", { pane_id: "rex:block:b-1", text: bad }),
        ).rejects.toMatchObject({ code: "invalid_params" });
        await expect(
          client.request("pane.send_text", { pane_id: "rex:block:b-1", text: bad, bracketed: true }),
        ).rejects.toMatchObject({ code: "invalid_params" });
        await expect(
          client.request("agent.prompt", { target: "rex:block:b-1", text: bad }),
        ).rejects.toMatchObject({ code: "invalid_params" });
      }

      expect(cliCalls).toEqual([]);
    },
  );
});

describe("RexClient capture protection, modal/password guards, tui-prompt alignment, and persistent rename (#193)", () => {
  it("parses modes, input_mode, block labels, and tail line slices accurately", () => {
    expect(parseRexModesPayload({})).toBeNull();
    expect(
      parseRexModesPayload({
        screen: "alternate",
        modes: [
          // ANSI mode 2004 (ansi: true) must NOT be confused with DEC private mode 2004 (`bracketed_paste`).
          { name: "other_ansi", number: 2004, ansi: true, set: false },
          { name: "bracketed_paste", number: 2004, set: true },
        ],
      }),
    ).toEqual({ screen: "alternate", bracketedPaste: true });
    expect(parseRexModesPayload({ screen: "unexpected", modes: null })).toEqual({
      screen: "primary",
      bracketedPaste: null,
    });
    expect(
      parseRexModesPayload({
        screen: "primary",
        modes: [{ name: "bracketed_paste", number: 2004, set: false }],
      }),
    ).toEqual({ screen: "primary", bracketedPaste: false });

    expect(parseRexInputModePayload({})).toBeNull();
    const passwordMode = parseRexInputModePayload({ echo: false, canonical: true, signals: true });
    const rawTuiMode = parseRexInputModePayload({ echo: false, canonical: false, signals: false });
    const normalShellMode = parseRexInputModePayload({ echo: true, canonical: true, signals: true });
    const minimalEchoFalse = parseRexInputModePayload({ echo: false });
    expect(isRexPasswordInputMode(passwordMode)).toBe(true);
    expect(isRexPasswordInputMode(minimalEchoFalse)).toBe(true);
    expect(isRexPasswordInputMode(rawTuiMode)).toBe(false);
    expect(isRexPasswordInputMode(normalShellMode)).toBe(false);
    expect(isRexPasswordInputMode(null)).toBe(false);

    expect(rexBlockLabelName("", "block:89abcdef-1234")).toBeNull();
    expect(rexBlockLabelName("shell", "block:89abcdef-1234")).toBeNull();
    expect(rexBlockLabelName("Block 89abcdef", "block:89abcdef-1234")).toBeNull();
    expect(rexBlockLabelName("Block b-claude", "block:b-claude")).toBeNull();
    expect(rexBlockLabelName("reviewer", "block:89abcdef-1234")).toBe("reviewer");
    expect(rexBlockLabelName("Block party", "block:89abcdef-1234")).toBe("Block party");

    expect(sliceTailLines("L1\nL2\nL3\n", 2)).toBe("L2\nL3\n");
    expect(sliceTailLines("L1\nL2\nL3", 2)).toBe("L2\nL3");
    expect(sliceTailLines("L1\nL2\n", 5)).toBe("L1\nL2\n");
  });

  it("caps capture via terminal.format max_bytes, honors source: 'visible' via terminal.size, and reads bounded tail via blob_read", async () => {
    const formatCalls: Array<Record<string, unknown>> = [];
    const blobCalls: Array<Record<string, unknown>> = [];
    let captureFallbackCount = 0;

    // Build a huge synthetic buffer (~2 MiB) so `format` returns a blob `id` + `total` and `blob_read` seeks straight to the tail.
    const lineBody = "scrollback-line-".padEnd(100, "x");
    const totalLines = 20_000;
    const hugeLines: string[] = [];
    for (let i = 1; i <= totalLines; i++) {
      hugeLines.push(`line-${String(i).padStart(5, "0")}:${lineBody}`);
    }
    const hugeBuf = Buffer.from(`${hugeLines.join("\n")}\n`, "utf8");
    const vtLines = Array.from({ length: 12 }, (_, idx) => `\x1b[32mrow-${idx + 1}\x1b[0m`);
    const vtContent = `${vtLines.join("\n")}\n`;

    let scenario: "single-vt" | "huge-blob" | "huge-blob-no-total" | "multibyte-chunked" | "fallback" = "single-vt";
    const utf8Text = "你好世界-line-1\n🚀表情符号-line-2\n最終行-line-3\n";
    const utf8Buf = Buffer.from(utf8Text, "utf8");

    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "capture-hooks"),
      env: {},
      includeRemoteHosts: false,
      readProcArgv: async () => null,
      execRex: async (args) => {
        const rest = args.filter((arg) => arg !== "--autostart=false");
        if (rest[0] === "ls") {
          return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "Work" }] }), stderr: "" };
        }
        if (rest[0] === "window" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              windows: [
                {
                  window_id: "window:w-1",
                  label: "W1",
                  focused_block_id: "block:b-1",
                  layers: [{ blocks: [{ block_id: "block:b-1", label: "shell", creator_name: "com.superlogical.terminal" }] }],
                },
              ],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest[rest.indexOf("-b") + 2]!;
          const rawArg = rest[rest.indexOf("-b") + 3];
          const parsedArg = rawArg ? (JSON.parse(rawArg) as Record<string, unknown>) : {};
          if (method === "size") {
            return {
              stdout: JSON.stringify({
                columns: 120,
                rows: 4,
                cell_width_px: 10,
                cell_height_px: 20,
                owner: null,
                desired: [],
              }),
              stderr: "",
            };
          }
          if (method === "format") {
            formatCalls.push(parsedArg);
            expect(typeof parsedArg.max_bytes).toBe("number");
            expect(parsedArg.max_bytes).toBe(REX_FORMAT_MAX_BYTES);
            expect((parsedArg.max_bytes as number) <= 983_040).toBe(true);
            if (scenario === "fallback") {
              throw Object.assign(new Error("method_not_found"), {
                code: 3,
                stderr: 'netapi: no handler for method "com.superlogical.terminal.format" (status=404 code=method_not_found)',
              });
            }
            if (scenario === "single-vt") {
              return { stdout: JSON.stringify({ content: vtContent, eof: true, total: Buffer.byteLength(vtContent, "utf8") }), stderr: "" };
            }
            if (scenario === "huge-blob") {
              const firstSlice = hugeBuf.subarray(0, REX_FORMAT_MAX_BYTES).toString("utf8");
              return { stdout: JSON.stringify({ content: firstSlice, id: 7, total: hugeBuf.length, eof: false }), stderr: "" };
            }
            if (scenario === "huge-blob-no-total") {
              // Simulate an older server omitting `total` and `eof` in `format`, returning only `id`.
              const firstSlice = hugeBuf.subarray(0, 1024).toString("utf8");
              return { stdout: JSON.stringify({ content: firstSlice, id: 8 }), stderr: "" };
            }
            // multibyte-chunked: split UTF-8 buffer across small chunks to verify byte-offset advancement.
            const firstPart = utf8Buf.subarray(0, 12).toString("utf8"); // "你好世界" (12 UTF-8 bytes, 4 UTF-16 chars)
            return { stdout: JSON.stringify({ content: firstPart, id: 9, total: utf8Buf.length, eof: false }), stderr: "" };
          }
          if (method === "blob_read") {
            blobCalls.push(parsedArg);
            const id = parsedArg.id as number;
            const offset = (parsedArg.offset as number) ?? 0;
            if (id === 9) {
              const nextEnd = Math.min(utf8Buf.length, offset + 18);
              // Snap to valid UTF-8 boundary (don't split inside a multi-byte char)
              let end = nextEnd;
              while (end < utf8Buf.length && (utf8Buf[end]! & 0xc0) === 0x80) end += 1;
              const data = utf8Buf.subarray(offset, end).toString("utf8");
              return {
                stdout: JSON.stringify({ id, data, total: utf8Buf.length, eof: end >= utf8Buf.length }),
                stderr: "",
              };
            }
            const maxBytes = Math.min((parsedArg.max_bytes as number) || REX_FORMAT_MAX_BYTES, REX_FORMAT_MAX_BYTES);
            const end = Math.min(hugeBuf.length, offset + maxBytes);
            const data = hugeBuf.subarray(offset, end).toString("utf8");
            return {
              stdout: JSON.stringify({ id, data, total: hugeBuf.length, eof: end >= hugeBuf.length }),
              stderr: "",
            };
          }
        }
        if (rest[0] === "capture") {
          captureFallbackCount += 1;
          return { stdout: "fallback-1\nfallback-2\nfallback-3\nfallback-4\nfallback-5\n", stderr: "" };
        }
        return { stdout: "{}", stderr: "" };
      },
    });

    // 1. Single-reply `format` (vt) with `source: "visible"` slices strictly to `size.rows` (4) and preserves ANSI.
    const visibleVt = PaneReadResultSchema.parse(
      await client.readPane("rex:block:b-1", { source: "visible", stripAnsi: false }),
    );
    expect(visibleVt.read.text).toBe("\x1b[32mrow-9\x1b[0m\n\x1b[32mrow-10\x1b[0m\n\x1b[32mrow-11\x1b[0m\n\x1b[32mrow-12\x1b[0m\n");
    expect(formatCalls.at(-1)).toMatchObject({ format: "vt", trim: true, max_bytes: REX_FORMAT_MAX_BYTES });
    expect(blobCalls).toHaveLength(0);
    expect(captureFallbackCount).toBe(0);

    // 2. `source: "visible"` with `lines: 2` (< rows=4) and `stripAnsi: true` returns 2 stripped lines.
    const visibleLimited = PaneReadResultSchema.parse(
      await client.readPane("rex:block:b-1", { source: "visible", lines: 2, stripAnsi: true }),
    );
    expect(visibleLimited.read.text).toBe("row-11\nrow-12\n");

    // 3. Huge ~2 MiB scrollback with `source: "visible"`: jumps straight to tail in 1 `blob_read` call (never streaming 2 MiB!).
    scenario = "huge-blob";
    blobCalls.length = 0;
    const hugeVisible = PaneReadResultSchema.parse(
      await client.readPane("rex:block:b-1", { source: "visible", stripAnsi: true }),
    );
    expect(blobCalls.length).toBeLessThanOrEqual(2);
    expect((blobCalls[0]?.offset as number)).toBeGreaterThan(hugeBuf.length - 300_000);
    expect(hugeVisible.read.text.trimEnd().split("\n")).toEqual([
      `line-19997:${lineBody}`,
      `line-19998:${lineBody}`,
      `line-19999:${lineBody}`,
      `line-20000:${lineBody}`,
    ]);

    // 4. Older server omitting `total` & `eof` on `format` still discovers `total` on first `blob_read` and jumps to tail.
    scenario = "huge-blob-no-total";
    blobCalls.length = 0;
    const hugeNoTotal = PaneReadResultSchema.parse(
      await client.readPane("rex:block:b-1", { source: "recent-unwrapped", lines: 2, stripAnsi: true }),
    );
    expect(formatCalls.at(-1)).toMatchObject({ format: "text", trim: true, unwrap: true, max_bytes: REX_FORMAT_MAX_BYTES });
    expect(blobCalls.length).toBeLessThanOrEqual(4);
    expect(hugeNoTotal.read.text.trimEnd().split("\n")).toEqual([
      `line-19999:${lineBody}`,
      `line-20000:${lineBody}`,
    ]);

    // 5. Multi-byte UTF-8 chunked `blob_read` advances offset by UTF-8 byte length (not UTF-16 `.length`).
    scenario = "multibyte-chunked";
    blobCalls.length = 0;
    const utf8Read = PaneReadResultSchema.parse(await client.readPane("rex:block:b-1", { stripAnsi: true }));
    expect(utf8Read.read.text).toBe(utf8Text);
    expect(blobCalls[0]?.offset).toBe(12);

    // 6. Fallback to `rex capture` when `block call format` returns `method_not_found`.
    scenario = "fallback";
    const fallbackRead = PaneReadResultSchema.parse(
      await client.readPane("rex:block:b-1", { source: "visible", stripAnsi: true }),
    );
    expect(captureFallbackCount).toBe(1);
    expect(fallbackRead.read.text).toBe("fallback-2\nfallback-3\nfallback-4\nfallback-5\n");
  });

  it("refuses writes on password-input mode (echo: false, canonical: true), allows raw-mode TUIs and Windows not_found, and respects modes (screen, bracketed_paste)", async () => {
    let currentInputMode: unknown = { echo: false, canonical: true, signals: true };
    let inputModeError: Error | null = null;
    let currentModes: unknown = {
      screen: "alternate",
      modes: [{ name: "bracketed_paste", number: 2004, set: true }],
    };
    let fgIsShell = false;
    const screen = "Ready\n> input\n";
    const screenHash = hashGuardedScreen(screen);
    const writeCalls: Array<{ args: string[]; stdin?: string }> = [];

    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "modes-hooks"),
      promptEnterDelayMs: 0,
      env: {},
      includeRemoteHosts: false,
      readProcArgv: async () => null,
      execRex: async (args, opts) => {
        const rest = args.filter((arg) => arg !== "--autostart=false");
        if (rest[0] === "ls") {
          return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "Work" }] }), stderr: "" };
        }
        if (rest[0] === "window" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              windows: [
                {
                  window_id: "window:w-1",
                  label: "W1",
                  focused_block_id: "block:b-1",
                  layers: [{ blocks: [{ block_id: "block:b-1", label: "shell", creator_name: "com.superlogical.terminal" }] }],
                },
              ],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest[rest.indexOf("-b") + 2]!;
          if (method === "pwd") return { stdout: JSON.stringify({ pwd: "file://localhost/repo" }), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify({ title: "claude" }), stderr: "" };
          if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          if (method === "program_status") {
            return { stdout: JSON.stringify({ records: fgIsShell ? [] : [{ app: "claude", state: "idle" }] }), stderr: "" };
          }
          if (method === "process") {
            return {
              stdout: JSON.stringify({
                child: { pid: 4000, name: "zsh" },
                foreground: fgIsShell
                  ? { pid: 4000, name: "zsh", argv0: "-zsh", cwd: "/repo" }
                  : { pid: 4100, name: "claude", argv0: "claude", cwd: "/repo" },
              }),
              stderr: "",
            };
          }
          if (method === "input_mode") {
            if (inputModeError) throw inputModeError;
            return { stdout: JSON.stringify(currentInputMode), stderr: "" };
          }
          if (method === "modes") {
            return { stdout: JSON.stringify(currentModes), stderr: "" };
          }
          if (method === "format") {
            return { stdout: JSON.stringify({ content: screen, eof: true }), stderr: "" };
          }
          if (method === "size") {
            return { stdout: JSON.stringify({ columns: 100, rows: 30 }), stderr: "" };
          }
        }
        if ((rest[0] === "api" && rest.includes("block.event")) || rest[0] === "send" || rest[0] === "send-key") {
          writeCalls.push({ args: [...rest], stdin: opts?.stdin });
          return { stdout: "{}", stderr: "" };
        }
        return { stdout: "{}", stderr: "" };
      },
    });

    // 1. Password prompt (`echo: false, canonical: true`): refuse agentPrompt, sendText (literal & bracketed), guardedSendKeys, startAgent.
    await expect(client.agentPrompt({ target: "rex:block:b-1", text: "secret-leak" })).rejects.toMatchObject({
      code: "agent_not_ready",
      message: expect.stringMatching(/password input|echo disabled/i),
    });
    await expect(client.sendText("rex:block:b-1", "literal", {}, false)).rejects.toMatchObject({
      code: "agent_not_ready",
      message: expect.stringMatching(/password input|echo disabled/i),
    });
    await expect(client.sendText("rex:block:b-1", "bracketed", {}, true)).rejects.toMatchObject({
      code: "agent_not_ready",
      message: expect.stringMatching(/password input|echo disabled/i),
    });
    const guardedRefused = GuardedSendKeysResultSchema.parse(
      await client.guardedSendKeys("rex:block:b-1", screenHash, ["enter"], {
        expectedPid: 4100,
        markPromptSubmitted: true,
      }),
    );
    expect(guardedRefused).toMatchObject({
      type: "rejected",
      mode: "best-effort",
      code: "unavailable",
      message: expect.stringMatching(/password input|echo disabled/i),
    });
    expect(writeCalls).toEqual([]);

    // startAgent on shell block waiting for password (`echo: false, canonical: true`) -> agent_not_ready, zero writes.
    fgIsShell = true;
    await expect(client.startAgent({ kind: "claude", paneId: "rex:block:b-1", name: "w1" })).rejects.toMatchObject({
      code: "agent_not_ready",
      message: expect.stringMatching(/password input|echo disabled/i),
    });
    expect(writeCalls).toEqual([]);

    // Raw paneSendKeys still works so a user/caller can send Ctrl+C or Escape to cancel a password prompt.
    await client.paneSendKeys("rex:block:b-1", ["ctrl+c"]);
    expect(writeCalls).toEqual([{ args: ["send-key", "-s", "session:s-1", "-b", "block:b-1", "ctrl+c"], stdin: undefined }]);
    writeCalls.length = 0;

    // 2. startAgent on shell block stuck in alternate screen -> agent_pane_busy, zero writes.
    currentInputMode = { echo: true, canonical: true, signals: true };
    currentModes = { screen: "alternate", modes: [] };
    await expect(client.startAgent({ kind: "claude", paneId: "rex:block:b-1", name: "w1" })).rejects.toMatchObject({
      code: "agent_pane_busy",
      message: expect.stringMatching(/alternate screen/i),
    });
    expect(writeCalls).toEqual([]);

    // 3. Raw-mode fullscreen TUI agent (`echo: false, canonical: false`, `screen: "alternate"`, `bracketed_paste: true`) -> ALLOWED!
    fgIsShell = false;
    currentInputMode = { echo: false, canonical: false, signals: false };
    currentModes = {
      screen: "alternate",
      modes: [{ name: "bracketed_paste", number: 2004, set: true }],
    };
    await expect(client.agentPrompt({ target: "rex:block:b-1", text: "line 1\nline 2", expectedPid: 4100 })).resolves.toMatchObject({
      type: "agent_prompted",
    });
    expect(writeCalls.map((c) => c.args[0])).toEqual(["api", "send-key"]);
    writeCalls.length = 0;

    const guardedOk = GuardedSendKeysResultSchema.parse(
      await client.guardedSendKeys("rex:block:b-1", screenHash, ["enter"], { expectedPid: 4100 }),
    );
    expect(guardedOk).toEqual({ type: "ok", mode: "best-effort" });
    expect(writeCalls).toHaveLength(1);
    writeCalls.length = 0;

    // 4. `input_mode` returning `not_found` (Windows / older server) falls back gracefully without blocking writes.
    inputModeError = Object.assign(new Error("not_found"), {
      code: 3,
      stderr: "Error: input_mode not supported on Windows (code=not_found)",
    });
    await expect(client.sendText("rex:block:b-1", "hello", {}, false)).resolves.toEqual({ type: "ok" });
    expect(writeCalls).toEqual([{ args: ["send", "-s", "session:s-1", "-b", "block:b-1"], stdin: "hello" }]);
    writeCalls.length = 0;
    inputModeError = null;

    // 5. `bracketed_paste: false`: single-line paste/prompt uses literal `rex send`; multi-line refuses cleanly!
    currentModes = {
      screen: "primary",
      modes: [{ name: "bracketed_paste", number: 2004, set: false }],
    };
    await expect(client.sendText("rex:block:b-1", "single-line", {}, true)).resolves.toEqual({ type: "ok" });
    expect(writeCalls).toEqual([{ args: ["send", "-s", "session:s-1", "-b", "block:b-1"], stdin: "single-line" }]);
    writeCalls.length = 0;

    await expect(client.agentPrompt({ target: "rex:block:b-1", text: "single prompt" })).resolves.toMatchObject({
      type: "agent_prompted",
    });
    expect(writeCalls).toEqual([
      { args: ["send", "-s", "session:s-1", "-b", "block:b-1"], stdin: "single prompt" },
      { args: ["send-key", "-s", "session:s-1", "-b", "block:b-1", "enter"], stdin: undefined },
    ]);
    writeCalls.length = 0;

    await expect(client.sendText("rex:block:b-1", "line1\nline2", {}, true)).rejects.toMatchObject({
      code: "agent_not_ready",
      message: expect.stringMatching(/bracketed paste/i),
    });
    await expect(client.agentPrompt({ target: "rex:block:b-1", text: "line1\nline2" })).rejects.toMatchObject({
      code: "agent_not_ready",
      message: expect.stringMatching(/bracketed paste/i),
    });
    expect(writeCalls).toEqual([]);
  });

  it("runs tui-prompt.ts split paste -> verify -> guarded-Enter with expected_pid end-to-end on RexClient", async () => {
    const emptyBox = [
      "Claude Code v2.1",
      "",
      "────────────────────────────────────────────────",
      "❯ ",
      "────────────────────────────────────────────────",
      "  ? for shortcuts",
    ].join("\n");
    let visibleScreen = emptyBox;
    let liveFgPid = 4100;
    let inputMode: unknown = { echo: false, canonical: false, signals: false };
    let mutateAfterPaste = false;
    const ops: string[] = [];

    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "tui-prompt-hooks"),
      promptEnterDelayMs: 0,
      env: {},
      includeRemoteHosts: false,
      readProcArgv: async () => null,
      execRex: async (args, opts) => {
        const rest = args.filter((arg) => arg !== "--autostart=false");
        if (rest[0] === "ls") {
          return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "Work" }] }), stderr: "" };
        }
        if (rest[0] === "window" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              windows: [
                {
                  window_id: "window:w-1",
                  label: "W1",
                  focused_block_id: "block:b-1",
                  layers: [{ blocks: [{ block_id: "block:b-1", label: "shell", creator_name: "com.superlogical.terminal" }] }],
                },
              ],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest[rest.indexOf("-b") + 2]!;
          if (method === "pwd") return { stdout: JSON.stringify({ pwd: "file://localhost/repo" }), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify({ title: "claude" }), stderr: "" };
          if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          if (method === "program_status") {
            return { stdout: JSON.stringify({ records: [{ app: "claude", state: "idle" }] }), stderr: "" };
          }
          if (method === "process") {
            return {
              stdout: JSON.stringify({
                child: { pid: 4000, name: "zsh" },
                foreground: { pid: liveFgPid, name: "claude", argv0: "claude", cwd: "/repo" },
              }),
              stderr: "",
            };
          }
          if (method === "input_mode") return { stdout: JSON.stringify(inputMode), stderr: "" };
          if (method === "modes") {
            return {
              stdout: JSON.stringify({
                screen: "alternate",
                modes: [{ name: "bracketed_paste", number: 2004, set: true }],
              }),
              stderr: "",
            };
          }
          if (method === "size") return { stdout: JSON.stringify({ columns: 100, rows: 10 }), stderr: "" };
          if (method === "format") {
            // Prepend scrollback lines to prove `source: "visible"` slices strictly to the viewport (`rows: 10`).
            const withScrollback = `old-scrollback-1\nold-scrollback-2\nold-scrollback-3\nold-scrollback-4\nold-scrollback-5\n${visibleScreen}\n`;
            const out = { stdout: JSON.stringify({ content: withScrollback, eof: true }), stderr: "" };
            if (mutateAfterPaste && visibleScreen.includes("❯ fix bug")) {
              // Simulate screen changing between post-paste read and guardedSendKeys re-read.
              visibleScreen = `${visibleScreen}\n[unexpected popup]`;
              mutateAfterPaste = false;
            }
            return out;
          }
        }
        if (rest[0] === "send") {
          ops.push(`send:${opts?.stdin ?? ""}`);
          visibleScreen = emptyBox.replace("❯ ", `❯ ${opts?.stdin ?? ""}`);
          return { stdout: "", stderr: "" };
        }
        if (rest[0] === "api" && rest.includes("block.event")) {
          const payload = JSON.parse(rest[rest.indexOf("block.event") + 1]!) as { event: { payload: { text: string } } };
          ops.push(`paste:${payload.event.payload.text}`);
          visibleScreen = emptyBox.replace("❯ ", `❯ ${payload.event.payload.text}`);
          return { stdout: "{}", stderr: "" };
        }
        if (rest[0] === "send-key") {
          ops.push(`key:${rest.slice(5).join(",")}`);
          return { stdout: "", stderr: "" };
        }
        return { stdout: "{}", stderr: "" };
      },
    });

    expect(client.capabilities("rex:block:b-1")).toMatchObject({
      ansiScreenRead: true,
      guardedWrite: "best-effort",
    });

    const makeCtx = () => ({
      clientMessageId: "msg-rex-1",
      delivery: "auto" as const,
      promptSettleMs: 0,
      capabilities: (paneId?: string) => client.capabilities(paneId),
      signal: new AbortController().signal,
      request: ((method, params, opts) => client.request(method, params, opts)) as Parameters<
        typeof claudeAdapter.submitPrompt
      >[2]["request"],
    });
    const makeTarget = (pid = 4100) => ({
      pid,
      ref: null,
      instanceId: `inst-${pid}`,
      paneId: "rex:block:b-1",
      terminalId: "rex:block:b-1",
      agentKind: "claude",
      pane: {
        paneId: "rex:block:b-1",
        terminalId: "rex:block:b-1",
        process: {
          pane_id: "rex:block:b-1",
          shell_pid: 4000,
          foreground_process_group_id: pid,
          tty: null,
          foreground_processes: [],
        },
      },
    });

    // 1. Happy path: split paste -> verify -> guarded Enter succeeds.
    const ok = await claudeAdapter.submitPrompt(makeTarget(4100), "fix bug", makeCtx());
    expect(ok).toEqual({ type: "accepted" });
    expect(ops).toEqual(["send:fix bug", "key:enter"]);

    // 2. PID changed before write -> refused cleanly (`rejected`), zero writes.
    ops.length = 0;
    visibleScreen = emptyBox;
    liveFgPid = 4999;
    const pidMismatch = await claudeAdapter.submitPrompt(makeTarget(4100), "fix bug", makeCtx());
    expect(pidMismatch).toMatchObject({ type: "rejected" });
    expect(ops).toEqual([]);

    // 3. Screen drifts after paste before guarded Enter -> `written_not_submitted`, Enter NOT sent.
    liveFgPid = 4100;
    visibleScreen = emptyBox;
    mutateAfterPaste = true;
    const drifted = await claudeAdapter.submitPrompt(makeTarget(4100), "fix bug", makeCtx());
    expect(drifted).toMatchObject({ type: "written_not_submitted" });
    expect(ops).toEqual(["send:fix bug"]);

    // 4. Password prompt (`echo: false, canonical: true`) -> refused cleanly (`rejected`), zero writes.
    ops.length = 0;
    visibleScreen = emptyBox;
    inputMode = { echo: false, canonical: true, signals: true };
    const passwordRefused = await claudeAdapter.submitPrompt(makeTarget(4100), "fix bug", makeCtx());
    expect(passwordRefused).toMatchObject({ type: "rejected" });
    expect(ops).toEqual([]);
  });

  it("persists agent.rename via session.set_block_label across RexClient reloads, clears default labels on null, and adopts external renames", async () => {
    let persistedLabel = "shell";
    const setLabelPayloads: Array<Record<string, unknown>> = [];

    const makeExecRex = () => async (args: readonly string[]) => {
      const rest = args.filter((arg) => arg !== "--autostart=false");
      if (rest[0] === "ls") {
        return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "Work" }] }), stderr: "" };
      }
      if (rest[0] === "window" && rest[1] === "ls") {
        return {
          stdout: JSON.stringify({
            windows: [
              {
                window_id: "window:w-1",
                label: "W1",
                focused_block_id: "block:89abcdef-1234",
                layers: [
                  {
                    blocks: [
                      {
                        block_id: "block:89abcdef-1234",
                        label: persistedLabel,
                        creator_name: "com.superlogical.terminal",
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
        const method = rest[rest.indexOf("-b") + 2]!;
        if (method === "pwd") return { stdout: JSON.stringify({ pwd: "file://localhost/repo" }), stderr: "" };
        if (method === "title") return { stdout: JSON.stringify({ title: "Claude" }), stderr: "" };
        if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
        if (method === "program_status") {
          return { stdout: JSON.stringify({ records: [{ app: "claude", state: "idle" }] }), stderr: "" };
        }
        if (method === "process") {
          return {
            stdout: JSON.stringify({
              child: { pid: 4000, name: "zsh" },
              foreground: { pid: 4100, name: "claude", argv0: "claude", cwd: "/repo" },
            }),
            stderr: "",
          };
        }
      }
      if (rest[0] === "api" && rest[1] === "call" && rest[4] === "session.set_block_label") {
        const payload = JSON.parse(rest[5]!) as { session_id: string; block_id: string; label: string };
        setLabelPayloads.push(payload);
        const trimmed = payload.label.trim();
        // Per Rex schema: empty label restores a default like `Block 89abcdef`.
        persistedLabel = trimmed ? trimmed : "Block 89abcdef";
        return { stdout: JSON.stringify({ revision: setLabelPayloads.length }), stderr: "" };
      }
      return { stdout: "{}", stderr: "" };
    };

    const client1 = createRexClient({
      home: dir,
      hookStateDir: join(dir, "rename-hooks-1"),
      env: {},
      includeRemoteHosts: false,
      readProcArgv: async () => null,
      execRex: makeExecRex(),
    });

    // Initial default `"shell"` label maps to `name: null`.
    const initial = AgentInfoResultSchema.parse(await client1.agentGet("rex:block:89abcdef-1234"));
    expect(initial.agent.name).toBeNull();

    // Control chars and >128 chars are rejected with `invalid_params` before calling Rex.
    await expect(client1.renameAgent("rex:block:89abcdef-1234", "bad\x07name")).rejects.toMatchObject({
      code: "invalid_params",
    });
    await expect(client1.renameAgent("rex:block:89abcdef-1234", "x".repeat(129))).rejects.toMatchObject({
      code: "invalid_params",
    });
    expect(setLabelPayloads).toEqual([]);

    // Rename persists via `session.set_block_label`.
    const renamed = AgentInfoResultSchema.parse(await client1.renameAgent("rex:block:89abcdef-1234", "  reviewer  "));
    expect(renamed.agent.name).toBe("reviewer");
    expect(setLabelPayloads).toEqual([
      { session_id: "session:s-1", block_id: "block:89abcdef-1234", label: "reviewer" },
    ]);
    client1.dispose();

    // Fresh `RexClient` instance (simulating plugin reload with empty in-memory maps) still sees `"reviewer"`.
    const client2 = createRexClient({
      home: dir,
      hookStateDir: join(dir, "rename-hooks-2"),
      env: {},
      includeRemoteHosts: false,
      readProcArgv: async () => null,
      execRex: makeExecRex(),
    });
    const reloaded = AgentInfoResultSchema.parse(await client2.agentGet("reviewer"));
    expect(reloaded.agent.pane_id).toBe("rex:block:89abcdef-1234");
    expect(reloaded.agent.name).toBe("reviewer");

    // External rename in Rex GUI (without going through client2.renameAgent) is adopted on next refresh.
    persistedLabel = "architect";
    const external = AgentInfoResultSchema.parse(await client2.agentGet("rex:block:89abcdef-1234"));
    expect(external.agent.name).toBe("architect");

    // Clearing label (`name: null`) calls `session.set_block_label` with `label: ""`, restoring `"Block 89abcdef"` -> `name: null`.
    const cleared = AgentInfoResultSchema.parse(await client2.renameAgent("rex:block:89abcdef-1234", null));
    expect(cleared.agent.name).toBeNull();
    expect(setLabelPayloads.at(-1)).toEqual({
      session_id: "session:s-1",
      block_id: "block:89abcdef-1234",
      label: "",
    });
    expect(persistedLabel).toBe("Block 89abcdef");
    client2.dispose();

    // Another fresh `RexClient` reload confirms cleared `"Block 89abcdef"` still maps to `name: null`.
    const client3 = createRexClient({
      home: dir,
      hookStateDir: join(dir, "rename-hooks-3"),
      env: {},
      includeRemoteHosts: false,
      readProcArgv: async () => null,
      execRex: makeExecRex(),
    });
    const afterClear = AgentInfoResultSchema.parse(await client3.agentGet("rex:block:89abcdef-1234"));
    expect(afterClear.agent.name).toBeNull();
    client3.dispose();
  });

  it("rexStatus() and ping() keep sessions/blocks local-only and expose cached remoteSessions separately without issuing SSH calls (QA-19)", async () => {
    const calls: string[][] = [];
    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "status-hooks"),
      env: {},
      includeRemoteHosts: true,
      localCacheTtlMs: 30_000,
      remoteCacheTtlMs: 30_000,
      hostListCacheTtlMs: 30_000,
      readProcArgv: async () => null,
      execRex: async (args) => {
        calls.push([...args]);
        if (args.includes("version")) return { stdout: JSON.stringify({ version: "1.0.1" }), stderr: "" };
        if (args.includes("server") && args.includes("status")) {
          return { stdout: JSON.stringify({ version: "1.0.1", sessions: 2, blocks: 5 }), stderr: "" };
        }
        if (args.includes("hosts") && args.includes("list")) {
          return { stdout: JSON.stringify({ hosts: [{ label: "box-a" }] }), stderr: "" };
        }
        const hostIdx = args.indexOf("-S");
        const host = hostIdx >= 0 ? args[hostIdx + 1] : null;
        if (args.includes("ls") && !args.includes("window") && !args.includes("block")) {
          if (host === "box-a") {
            return {
              stdout: JSON.stringify([
                { id: "session:rs-1", label: "remote-1" },
                { id: "session:rs-2", label: "remote-2" },
                { id: "session:rs-3", label: "remote-3" },
              ]),
              stderr: "",
            };
          }
          return {
            stdout: JSON.stringify([
              { id: "session:ls-1", label: "local-1" },
              { id: "session:ls-2", label: "local-2" },
            ]),
            stderr: "",
          };
        }
        if (args.includes("window") && args.includes("ls")) {
          return { stdout: JSON.stringify([]), stderr: "" };
        }
        if (args.includes("block") && args.includes("ls")) {
          return { stdout: JSON.stringify([]), stderr: "" };
        }
        return { stdout: JSON.stringify({}), stderr: "" };
      },
    });
    try {
      // 1. Cold (no remote snapshots cached yet): remoteSessions is omitted (unknown), sessions is local-only (2).
      const cold = await client.rexStatus();
      expect(cold.sessions).toBe(2);
      expect(cold.blocks).toBe(5);
      expect(cold.remoteSessions).toBeUndefined();
      expect(cold.remoteBlocks).toBeUndefined();

      // 2. Populate remote host cache via listWorkspaces().
      await client.listWorkspaces();
      calls.length = 0;

      // 3. Warm: rexStatus() & ping() keep local sessions=2, expose remoteSessions=3 separately, and make zero `-S` SSH calls!
      const warm = await client.rexStatus();
      expect(warm.sessions).toBe(2);
      expect(warm.blocks).toBe(5);
      expect(warm.remoteSessions).toBe(3);
      expect(warm.remoteBlocks).toBe(0);
      expect(calls.filter((c) => c.includes("-S"))).toEqual([]);

      const pong = PingResultSchema.parse(await client.ping());
      expect(pong.capabilities).toMatchObject({
        backend: "rex",
        sessions: 2,
        blocks: 5,
        remoteSessions: 3,
        remoteBlocks: 0,
      });
    } finally {
      client.dispose();
    }
  });

  it("ping() skips raw block enumeration when `rex server status --json` omits `blocks`, and `agentList()` skips `program_resume_records` when `--restore=false`", async () => {
    const calls: string[][] = [];
    let serverArgv: string[] = ["rex", "server", "run", "--restore=false"];
    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "ping-fast-hooks"),
      env: {},
      includeRemoteHosts: false,
      localCacheTtlMs: 0,
      readProcArgv: async (pid) => (pid === 4242 ? serverArgv : null),
      execRex: async (args) => {
        calls.push([...args]);
        const rest = args[0] === "--autostart=false" ? args.slice(1) : args;
        if (rest[0] === "version") return { stdout: JSON.stringify({ version: "1.0.1" }), stderr: "" };
        if (rest[0] === "server" && rest[1] === "status") {
          // Real rex 1.0.1 shape: reports `session_count` and `pid`, omits `blocks`/`block_count`.
          return { stdout: JSON.stringify({ rex_version: "1.0.1", api_revision: 25, pid: 4242, session_count: 3 }), stderr: "" };
        }
        if (rest[0] === "ls") {
          return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "work" }] }), stderr: "" };
        }
        if (rest[0] === "window" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              active_window_id: "window:w-1",
              windows: [{ window_id: "window:w-1", label: "main", focused_block_id: "block:b-1" }],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              blocks: [{ block_id: "block:b-1", window_id: "window:w-1", creator_name: "com.superlogical.terminal", label: "claude", placement: "placed" }],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest[rest.indexOf("-b") + 2];
          if (method === "process") {
            return {
              stdout: JSON.stringify({
                child: { pid: 5000, name: "bash" },
                foreground: { pid: 5001, name: "claude", argv0: "claude", cwd: "/work" },
              }),
              stderr: "",
            };
          }
          if (method === "pwd") return { stdout: JSON.stringify("file://host/work"), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify({ title: "claude" }), stderr: "" };
          if (method === "program_status") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          return { stdout: JSON.stringify({}), stderr: "" };
        }
        return { stdout: JSON.stringify({}), stderr: "" };
      },
    });
    try {
      // 1. ping() must NOT spawn `rex ls` or `rex window ls` just to count unused `blocks`.
      const pong = PingResultSchema.parse(await client.ping());
      expect(pong.capabilities).toMatchObject({ backend: "rex", running: true, sessions: 3 });
      expect((pong.capabilities as Record<string, unknown>).blocks).toBeUndefined();
      expect(calls.some((c) => c.includes("ls"))).toBe(false);

      // 2. With `--restore=false` observed during ping(), agentList() must NOT call `program_resume_records`.
      calls.length = 0;
      await client.agentList();
      expect(calls.some((c) => c.includes("program_resume_records"))).toBe(false);

      // 3. When restore is enabled on the server, agentList() calls `program_resume_records` again.
      serverArgv = ["rex", "server", "run", "--restore=true"];
      await client.ping();
      calls.length = 0;
      await client.agentList();
      expect(calls.some((c) => c.includes("program_resume_records"))).toBe(true);
    } finally {
      client.dispose();
    }
  });

  it("passes --no-daemon when launching codex in-place or via rex run without duplicating it (#246)", async () => {
    const sent: Array<{ args: readonly string[]; stdin?: string }> = [];
    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "codex-nodaemon-hooks"),
      env: {},
      includeRemoteHosts: false,
      readProcArgv: async () => null,
      execRex: async (args, opts) => {
        sent.push({ args: [...args], stdin: opts?.stdin });
        const rest = args[0] === "--autostart=false" ? args.slice(1) : args;
        if (rest[0] === "ls") {
          return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "work" }] }), stderr: "" };
        }
        if (rest[0] === "window" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              active_window_id: "window:w-1",
              windows: [{ window_id: "window:w-1", label: "main", focused_block_id: "block:b-shell" }],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              blocks: [
                {
                  block_id: "block:b-shell",
                  window_id: "window:w-1",
                  creator_name: "com.superlogical.terminal",
                  label: "zsh",
                  placement: "placed",
                },
              ],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest.find((t) => t === "process" || t === "program_status" || t === "pwd" || t === "title" || t === "input_mode" || t === "modes");
          if (method === "process") {
            return {
              stdout: JSON.stringify({
                child: { pid: 900, name: "zsh" },
                foreground: { pid: 900, name: "zsh", argv0: "-zsh", argv: ["-zsh"], cwd: "/repo" },
              }),
              stderr: "",
            };
          }
          if (method === "program_status") return { stdout: JSON.stringify({ state: "idle" }), stderr: "" };
          if (method === "pwd") return { stdout: "/repo\n", stderr: "" };
          if (method === "title") return { stdout: "zsh\n", stderr: "" };
          if (method === "input_mode") return { stdout: JSON.stringify({ mode: "normal" }), stderr: "" };
          if (method === "modes") return { stdout: JSON.stringify({ screen: "normal", bracketed_paste: true }), stderr: "" };
        }
        if (rest[0] === "run") {
          return { stdout: JSON.stringify({ window_id: "window:w-2", block_id: "block:b-codex" }), stderr: "" };
        }
        return { stdout: JSON.stringify({ ok: true }), stderr: "" };
      },
    });
    try {
      // 1. In-place launch inside existing shell block -> prepends --no-daemon
      await client.request("agent.start", {
        name: "cx-1",
        kind: "codex",
        pane_id: "rex:block:b-shell",
        args: ["--model", "gpt-5.4"],
      });
      const inPlaceSend = sent.find((c) => c.args.includes("send") && c.stdin !== undefined);
      expect(inPlaceSend?.stdin).toBe("codex --no-daemon --model gpt-5.4");

      // 2. In-place relaunch/reset where args already include --no-daemon -> no duplicate
      sent.length = 0;
      await client.request("agent.start", {
        name: "cx-2",
        kind: "codex",
        pane_id: "rex:block:b-shell",
        args: ["--no-daemon", "--model", "gpt-5.4"],
      });
      const dedupSend = sent.find((c) => c.args.includes("send") && c.stdin !== undefined);
      expect(dedupSend?.stdin).toBe("codex --no-daemon --model gpt-5.4");

      // 3. Direct `rex run` with already-present --no-daemon -> no duplicate
      sent.length = 0;
      await client.request("agent.start", {
        name: "cx-3",
        kind: "codex",
        workspace_id: "rex:session:s-1",
        cwd: "/repo",
        args: ["--no-daemon", "resume", "sess-1"],
      });
      const runCall = sent.find((c) => c.args.includes("run"));
      expect(runCall?.args.slice(runCall.args.indexOf("--") + 1)).toEqual([
        "codex",
        "--no-daemon",
        "resume",
        "sess-1",
      ]);
    } finally {
      client.dispose();
    }
  });

  it("enforces live expected_pid in pane.send_text (match, mismatch, read failure/unsupported, and invalid_params write zero bytes)", async () => {
    const cliCalls: string[][] = [];
    let processReplyMode: "match" | "mismatch" | "fail" | "unsupported" = "match";
    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "send-text-pid-hooks"),
      env: {},
      includeRemoteHosts: false,
      promptEnterDelayMs: 0,
      readProcArgv: async () => null,
      execRex: async (args) => {
        const rest = args.filter((arg) => arg !== "--autostart=false");
        cliCalls.push([...rest]);
        if (rest[0] === "ls") {
          return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "ws" }] }), stderr: "" };
        }
        if (rest[0] === "window") {
          return {
            stdout: JSON.stringify({
              windows: [
                {
                  window_id: "window:w-1",
                  label: "W",
                  focused_block_id: "block:b-1",
                  layers: [
                    { blocks: [{ block_id: "block:b-1", label: "claude", creator_name: "com.superlogical.terminal" }] },
                  ],
                },
              ],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest[rest.indexOf("-b") + 2]!;
          if (method === "input_mode") return { stdout: JSON.stringify({ mode: "normal" }), stderr: "" };
          if (method === "modes") return { stdout: JSON.stringify({ bracketed_paste: true }), stderr: "" };
          if (method === "process") {
            if (processReplyMode === "fail") {
              throw new Error("rex process probe failed");
            }
            if (processReplyMode === "unsupported") {
              throw new Error("method_not_found");
            }
            const fgPid = processReplyMode === "match" ? 5050 : 6060;
            return {
              stdout: JSON.stringify({
                child: { pid: 4000, name: "zsh" },
                foreground: { pid: fgPid, name: "claude", argv0: "claude", cwd: "/repo" },
              }),
              stderr: "",
            };
          }
        }
        return { stdout: "{}", stderr: "" };
      },
    });
    const writeCalls = () => cliCalls.filter((c) => c[0] === "send" || c.includes("block.event"));

    try {
      // Warm cache via listPanes so we verify send_text with expected_pid performs a fresh block list & live process read.
      await client.listPanes();
      const windowListsBefore = cliCalls.filter((c) => c[0] === "window").length;

      // 1. Matching live foreground PID succeeds (both bracketed and literal).
      await client.request("pane.send_text", {
        pane_id: "rex:block:b-1",
        text: "/tmp/img.png",
        bracketed: true,
        expected_pid: 5050,
      });
      await client.request("pane.send_text", {
        pane_id: "rex:block:b-1",
        text: "hello",
        bracketed: false,
        expected_pid: 5050,
      });
      expect(cliCalls.filter((c) => c[0] === "window").length).toBeGreaterThan(windowListsBefore);
      expect(writeCalls()).toHaveLength(2);

      // 2. Mismatched live foreground PID rejects with `process_changed` and writes zero bytes.
      const writesBefore = writeCalls().length;
      processReplyMode = "mismatch";
      await expect(
        client.request("pane.send_text", {
          pane_id: "rex:block:b-1",
          text: "/tmp/img2.png",
          bracketed: true,
          expected_pid: 5050,
        }),
      ).rejects.toMatchObject({ code: "process_changed" });
      await expect(
        client.request("pane.send_text", {
          pane_id: "rex:block:b-1",
          text: "no-write",
          bracketed: false,
          expected_pid: 5050,
        }),
      ).rejects.toMatchObject({ code: "process_changed" });
      expect(writeCalls().length).toBe(writesBefore);

      // 3. Process read failure and unsupported method both reject and write zero bytes.
      processReplyMode = "fail";
      await expect(
        client.request("pane.send_text", {
          pane_id: "rex:block:b-1",
          text: "/tmp/fail.png",
          bracketed: true,
          expected_pid: 5050,
        }),
      ).rejects.toThrow("rex process probe failed");
      processReplyMode = "unsupported";
      await expect(
        client.request("pane.send_text", {
          pane_id: "rex:block:b-1",
          text: "/tmp/unsup.png",
          bracketed: true,
          expected_pid: 5050,
        }),
      ).rejects.toMatchObject({ code: "process_changed" });
      expect(writeCalls().length).toBe(writesBefore);

      // 4. Invalid expected_pid rejects with `invalid_params` and writes zero bytes.
      processReplyMode = "match";
      await expect(
        client.sendText("rex:block:b-1", "/tmp/bad.png", { expectedPid: -3 }, true),
      ).rejects.toMatchObject({ code: "invalid_params" });
      expect(writeCalls().length).toBe(writesBefore);
    } finally {
      client.dispose();
    }
  });
});

describe.runIf(hasRecordedRexFixtures())("RexClient (recorded golden fixtures replay)", () => {
  it("passes health, discovery, inspection, and input requests against checked-in real Rex golden fixtures", async () => {
    const bundle = await loadRexFixtureBundle();
    expect(bundle).not.toBeNull();
    const handle = createFixtureExecRex(bundle!);
    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "golden-hooks"),
      env: {},
      includeRemoteHosts: false,
      promptEnterDelayMs: 0,
      readProcArgv: async () => null,
      execRex: handle.execRex,
    });
    try {
      const pong = PingResultSchema.parse(await client.ping());
      expect(pong.type).toBe("pong");
      if (bundle!.meta.mode === "full") {
        const workspaces = WorkspaceListResultSchema.parse(await client.request("workspace.list"));
        const tabs = TabListResultSchema.parse(await client.request("tab.list"));
        const panes = PaneListResultSchema.parse(await client.request("pane.list"));
        expect(workspaces.workspaces.length).toBeGreaterThan(0);
        expect(tabs.tabs.length).toBeGreaterThan(0);
        expect(panes.panes.length).toBeGreaterThan(0);
        const firstPane = panes.panes[0]!;
        PaneProcessInfoResultSchema.parse(await client.request("pane.process_info", { pane_id: firstPane.pane_id }));
        PaneReadResultSchema.parse(await client.request("pane.read", { pane_id: firstPane.pane_id }));
      }
      expect(handle.unmatchedCalls).toEqual([]);
    } finally {
      client.dispose();
    }
  });
});
