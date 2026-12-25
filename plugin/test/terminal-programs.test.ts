import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentListResultSchema, type PaneProcessInfo, type PaneProcessInfoProcess } from "../server/backend/protocol.js";
import { defaultAgentProbes } from "../server/harness/registry.js";
import { detectHcAgentKind } from "../server/herdr-core/parse.js";
import { detectRexAgentKind } from "../server/rex/block-inspect.js";
import { isPlainShellForeground } from "../server/shell.js";
import { terminalProgramOf } from "../server/terminal-programs.js";
import { createTmuxClient, TMUX_FIELD_SEP } from "../server/tmux/client.js";
import { detectTmuxAgentKind } from "../server/tmux/detect.js";

type Leader = Pick<PaneProcessInfoProcess, "name" | "argv0" | "argv">;
const PROGRAMS: Array<[string, Leader]> = [
  ["omp", { name: "omp", argv0: "omp", argv: ["omp"] }],
  ["opencode", { name: "opencode", argv0: "/usr/local/bin/opencode", argv: ["/usr/local/bin/opencode"] }],
  ["gemini", { name: "node", argv0: "node", argv: ["node", "--no-warnings", "/usr/local/bin/gemini"] }],
  ["gemini", { name: "node", argv0: "node", argv: ["node", "/opt/lib/node_modules/@google/gemini-cli/dist/index.js"] }],
  ["omp", { name: "bun", argv0: "bun", argv: ["bun", "/opt/node_modules/@oh-my-pi/pi-coding-agent/src/cli.ts"] }],
  ["aider", { name: "python3.12", argv0: "python3.12", argv: ["python3.12", "/home/u/.local/bin/aider"] }],
];
const paneOf = (leader: Leader): PaneProcessInfo => ({
  pane_id: "p1", shell_pid: 10, foreground_process_group_id: 20, tty: "/dev/pts/1",
  foreground_processes: [{ pid: 20, cmdline: null, cwd: null, ...leader } as PaneProcessInfoProcess],
});

describe("programs with no chat adapter", () => {
  it.each(PROGRAMS)("names %s from %j", (program, leader) => {
    expect(terminalProgramOf(leader)).toBe(program);
  });

  it("does not name other programs, or a file argument that happens to match", () => {
    expect(terminalProgramOf({ name: "zsh", argv0: "-zsh", argv: ["-zsh"] })).toBeNull();
    expect(terminalProgramOf({ name: "claude", argv0: "claude", argv: ["claude"] })).toBeNull();
    expect(terminalProgramOf({ name: "vim", argv0: "vim", argv: ["vim", "gemini"] })).toBeNull();
    expect(terminalProgramOf({ name: "node", argv0: "node", argv: ["node", "server.js", "gemini"] })).toBeNull();
  });

  it.each(PROGRAMS)("%s is no agent on any backend, whatever app its pane still reports, and is no shell to type into (%j)", (_program, leader) => {
    const proc = paneOf(leader);
    for (const app of ["claude-code", "pi", "codex", "Antigravity-CLI", undefined]) {
      expect(detectHcAgentKind({ id: "t1", status: { state: "idle", app } } as never, proc, defaultAgentProbes), String(app)).toBeNull();
      expect(detectRexAgentKind(proc, app, defaultAgentProbes), String(app)).toBeNull();
    }
    expect(detectTmuxAgentKind(proc, defaultAgentProbes, { allowCommandHint: true })).toBeNull();
    expect(isPlainShellForeground(proc)).toBe(false);
  });

  it("still trusts the app hint when the foreground program is unknown to Mux", () => {
    const wrapper = paneOf({ name: "my-wrapper", argv0: "my-wrapper", argv: ["my-wrapper"] });
    expect(detectHcAgentKind({ id: "t1", status: { state: "idle", app: "claude-code" } } as never, wrapper, defaultAgentProbes)).toBe("claude");
    expect(detectRexAgentKind(wrapper, "claude-code", defaultAgentProbes)).toBe("claude");
  });

  it("a tmux pane that switched to one while its processes cannot be read is not kept as the previous agent", async () => {
    let command = "claude";
    let unreadable = false;
    const stateDir = join(tmpdir(), "pmx-terminal-programs-none");
    const enoent = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    const client = createTmuxClient({
      snapshotCacheTtlMs: 0,
      hookStore: { stateDir, home: stateDir, env: {} },
      execTmux: async (args) => ({
        stdout: args[0] === "list-panes"
          ? ["%1", "$0", "main", "@0", "work", "0", "1", "/repo", "1001", "/dev/pts/1", command, "0", "0", "0", "120", "40", ""].join(TMUX_FIELD_SEP)
          : "",
        stderr: "",
      }),
      processDeps: {
        platform: "linux",
        readFile: async (path) => {
          if (unreadable) throw enoent();
          if (path === "/proc/1001/stat") return "1001 (zsh) S 1 1001 1001 34817 2001 0 0 0 0";
          if (path === "/proc/2001/stat") return "2001 (claude) S 1001 2001 1001 34817 2001 0 0 0 0";
          if (path === "/proc/2001/cmdline") return "claude\0";
          throw enoent();
        },
        readdir: async (path) => {
          if (unreadable || path !== "/proc") throw enoent();
          return ["1001", "2001"];
        },
        readlink: async () => "/repo",
        execFile: async () => { throw new Error("ps failed"); },
      },
      readProcessInstanceId: async (pid) => `${pid}@t0`,
    });
    const kinds = async () => AgentListResultSchema.parse(await client.request("agent.list", {})).agents.map((agent) => agent.agent);
    try {
      expect(await kinds()).toEqual(["claude"]);
      unreadable = true;
      command = "2.1.337";
      expect(await kinds()).toEqual(["claude"]);
      command = "opencode";
      expect(await kinds()).toEqual([]);
    } finally {
      client.dispose();
    }
  });
});
