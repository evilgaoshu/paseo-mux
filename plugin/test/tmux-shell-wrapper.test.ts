import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PaneProcessInfoProcess } from "../server/backend/protocol.js";
import { createTmuxClient, TMUX_FIELD_SEP } from "../server/tmux/client.js";

const AGENT_SCRIPT = "/opt/lib/@anthropic-ai/claude-code/cli.js";
const PGID = 105;

const proc = (pid: number, name: string, argv: string[] | null): PaneProcessInfoProcess => ({
  pid,
  name,
  argv0: argv?.[0] ?? null,
  argv,
  cmdline: argv?.join(" ") ?? null,
  cwd: "/repo",
});

/** `#!/bin/sh` run as `claude`: the kernel names the process after the script, `argv[0]` stays the interpreter. */
const script = (interpreter = "/bin/sh") => proc(PGID, "claude", [interpreter, "/usr/local/bin/claude"]);
const agent = proc(106, "node", ["node", AGENT_SCRIPT]);

interface Pane {
  command: string;
  processes: PaneProcessInfoProcess[];
}

const running = (): Pane => ({ command: "sh", processes: [script(), agent] });

describe("tmux agent.prompt for an agent behind a shell wrapper (#657)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tmux-wrapper-test-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /**
   * `change` runs before every `list-panes`, so a test can end the agent between two of the driver's reads: the target
   * lookup, the first re-check, the one right before writing and the one before Enter.
   */
  function setup(pane: Pane, change: (pane: Pane, sent: string[][]) => void = () => {}) {
    const sent: string[][] = [];
    const client = createTmuxClient({
      promptEnterDelayMs: 0,
      snapshotCacheTtlMs: 60_000,
      hookStore: { stateDir: join(dir, "hooks"), home: dir, env: {} },
      execTmux: async (args) => {
        if (args[0] === "list-panes") {
          change(pane, sent);
          const fields = ["%5", "$0", "dev", "@0", "main", "0", "1", "/repo", "100", "/dev/pts/1", pane.command, "worker"];
          return { stdout: `${fields.join(TMUX_FIELD_SEP)}\n`, stderr: "" };
        }
        if (args[0] === "capture-pane") return { stdout: "Ready\n? for shortcuts\n", stderr: "" };
        if (args[0] === "send-keys" || args[0] === "set-buffer" || args[0] === "paste-buffer") sent.push([...args]);
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => ({
        pane_id: seed.paneId,
        shell_pid: 100,
        foreground_process_group_id: PGID,
        tty: seed.paneTty,
        foreground_processes: pane.processes,
      }),
    });
    const prompt = (extra: { expected_pid?: number; bracketed?: boolean } = {}) =>
      client.request("agent.prompt", { target: "tmux:%5", text: "Fix tests", ...extra });
    return { sent, prompt };
  }

  it.each([
    ["#!/bin/sh", "sh", "/bin/sh"],
    ["#!/bin/bash", "bash", "/bin/bash"],
  ])("sends to the agent a %s script runs", async (_label, command, interpreter) => {
    const { sent, prompt } = setup({ command, processes: [script(interpreter), agent] });
    await prompt({ expected_pid: PGID });
    expect(sent.map((args) => args.at(-1))).toEqual(["Fix tests", "Enter"]);
  });

  it("sends to the Antigravity CLI a script named `agy` runs", async () => {
    const processes = [proc(PGID, "agy", ["/bin/sh", "/usr/local/bin/agy"]), proc(106, "agy", ["/opt/agy/bin/agy"])];
    const { sent, prompt } = setup({ command: "sh", processes });
    await prompt();
    expect(sent.map((args) => args.at(-1))).toEqual(["Fix tests", "Enter"]);
  });

  it("finds the agent below a second shell inside the script", async () => {
    const inner = proc(107, "bash", ["bash", "-c", `node ${AGENT_SCRIPT}; :`]);
    const { sent, prompt } = setup({ command: "sh", processes: [script(), inner, agent] });
    await prompt();
    expect(sent.map((args) => args.at(-1))).toEqual(["Fix tests", "Enter"]);
  });

  it.each<[string, Pane]>([
    ["the agent exited and the script goes on", { command: "sh", processes: [script()] }],
    ["the script runs another program", { command: "sh", processes: [script(), proc(106, "sleep", ["sleep", "9"])] }],
    ["the script runs another agent", { command: "sh", processes: [script(), proc(106, "codex", ["codex"])] }],
    [
      "only a second script named like the agent remains",
      { command: "sh", processes: [script(), proc(106, "claude", ["/bin/sh", "/opt/claude"])] },
    ],
    ["the agent has exited but is not reaped", { command: "sh", processes: [script(), proc(106, "claude", null)] }],
    ["`ps` shows the agent as defunct", { command: "sh", processes: [script(), proc(106, "claude", ["<defunct>"])] }],
    ["another shell's prompt is back and the scan is stale", { command: "zsh", processes: [script(), agent] }],
    [
      "the leader is an interactive shell",
      { command: "sh", processes: [proc(PGID, "claude", ["/bin/sh", "-i"]), agent] },
    ],
    ["the leader's arguments are unknown", { command: "sh", processes: [proc(PGID, "claude", null), agent] }],
  ])("types nothing when %s", async (_label, pane) => {
    const { sent, prompt } = setup(pane);
    await expect(prompt()).rejects.toMatchObject({
      code: "agent_not_ready",
      message: "agent tmux:%5 is no longer the pane foreground process",
    });
    expect(sent).toEqual([]);
  });

  it("types nothing when the script is not the expected process", async () => {
    const { sent, prompt } = setup(running());
    await expect(prompt({ expected_pid: PGID + 1 })).rejects.toMatchObject({ code: "agent_not_ready" });
    expect(sent).toEqual([]);
  });

  it.each([false, true])("types nothing when the agent exits before the first byte (bracketed: %s)", async (bracketed) => {
    let reads = 0;
    const { sent, prompt } = setup(running(), (pane) => {
      if (++reads === 3) pane.processes = [script()];
    });
    await expect(prompt({ bracketed })).rejects.toMatchObject({ code: "agent_not_ready" });
    expect(sent).toEqual([]);
  });

  it("withholds Enter when the agent exits after the text was typed and the script goes on", async () => {
    const { sent, prompt } = setup(running(), (pane, written) => {
      if (written.length > 0) pane.processes = [script()];
    });
    await expect(prompt()).rejects.toMatchObject({ code: "written_not_submitted" });
    expect(sent.map((args) => args.at(-1))).toEqual(["Fix tests"]);
  });
});
