import { afterEach, describe, expect, it, vi } from "vitest";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { launchAgent } from "../server/launch.js";
import { createTmuxClient } from "../server/tmux/client.js";
import type { TtyInputMode } from "../server/tmux/launch-settle.js";

const SEP = "\t";
const CWD = "/repo";
type Phase = { at: number; foreground: "shell" | "codex"; mode: TtyInputMode; screen?: string };

/** One tmux pane whose launched `codex` follows `timeline` (ms after the launch Enter), on a virtual clock. */
function launchedPane(timeline: Phase[]) {
  let now = 0;
  let created = false;
  let enteredAt: number | null = null;
  let paneTitle = "";
  const written: string[] = [];
  const phase = (): Phase => {
    const elapsed = enteredAt === null ? -1 : now - enteredAt;
    return timeline.filter((p) => p.at <= elapsed).at(-1) ?? { at: -1, foreground: "shell", mode: "raw" };
  };
  const sleep = async (ms: number) => {
    now += ms;
  };
  const client = createTmuxClient({
    hookStore: { stateDir: "/nonexistent/hooks", home: "/nonexistent", env: {} },
    promptEnterDelayMs: 0,
    snapshotCacheTtlMs: 0,
    now: () => now,
    sleep,
    realpath: async (path) => path,
    readTtyInputMode: async () => phase().mode,
    execTmux: async (args) => {
      const ok = (stdout = "") => ({ stdout, stderr: "" });
      if (args[0] === "-V") return ok("tmux 3.5a\n");
      if (args[0] === "new-session") {
        created = true;
        return ok(["$1", "@1", "%1", CWD, CWD].join(SEP) + "\n");
      }
      if (args[0] === "display-message") return ok(`${CWD}\n`);
      if (args[0] === "select-pane") paneTitle = args[args.indexOf("-T") + 1] ?? "";
      if (args[0] === "send-keys" && args[1] === "-l") written.push(args.at(-1)!);
      if (args[0] === "send-keys" && (args.at(-1) === "Enter" || (args[1] === "-H" && args.at(-1) === "0d"))) {
        enteredAt ??= now;
      }
      if (args[0] === "list-panes" && created) {
        const command = phase().foreground === "codex" ? "codex" : "bash";
        return ok(["%1", "$1", "w", "@1", "shell", "0", "1", CWD, "100", "/dev/pts/1", command, paneTitle].join(SEP) + "\n");
      }
      if (args[0] === "capture-pane") return ok(phase().screen ?? "$ env 'codex'\n");
      return ok();
    },
    inspectProcess: async (seed) => {
      const codex = phase().foreground === "codex";
      const name = codex ? "codex" : "bash";
      const pid = codex ? 200 : 100;
      return {
        pane_id: seed.paneId,
        shell_pid: 100,
        foreground_process_group_id: pid,
        tty: seed.paneTty,
        foreground_processes: [{ pid, name, argv0: name, argv: [name], cmdline: name, cwd: CWD }],
      };
    },
  });
  const launch = () =>
    launchAgent(
      {
        request: (method, params, options) => client.request(method, params, options),
        checkDirectory: async () => undefined,
        realpath: async (path) => path,
        makeName: () => "paseo-abc123",
        now: () => now,
        sleep,
      },
      codexAdapter,
      { cwd: CWD, env: {}, mcpServers: {}, settings: {}, persist: true },
      new AbortController().signal,
    );
  return { client, launch, written, elapsed: () => now - (enteredAt ?? now), advance: sleep };
}

describe("tmux launch readiness", () => {
  afterEach(() => vi.restoreAllMocks());

  it("is not ready while the agent leaves its input to the line discipline, however quiet the screen is", async () => {
    const pane = launchedPane([
      { at: 0, foreground: "codex", mode: "line" },
      { at: 6_000, foreground: "codex", mode: "raw" },
    ]);
    await expect(pane.launch()).resolves.toMatchObject({ paneId: "tmux:%1" });
    expect(pane.elapsed()).toBeGreaterThanOrEqual(7_000);
    expect(pane.elapsed()).toBeLessThan(8_000);
  });

  it("refuses a prompt with nothing written until the launched agent takes input", async () => {
    const pane = launchedPane([
      { at: 0, foreground: "codex", mode: "line" },
      { at: 1_000, foreground: "codex", mode: "raw" },
    ]);
    const { root_pane: root } = (await pane.client.createWorkspace({ cwd: CWD, label: "w" })) as { root_pane: { pane_id: string } };
    await pane.client.startAgent({ kind: "codex", name: "paseo-abc123", paneId: root.pane_id });
    const launchCommands = pane.written.length;
    const prompt = () => pane.client.request("agent.prompt", { target: root.pane_id, text: "rm -rf build" });

    await expect(prompt()).rejects.toMatchObject({ code: "agent_not_ready" });
    await pane.advance(1_000);
    await expect(prompt()).rejects.toMatchObject({ code: "agent_not_ready" });
    expect(pane.written).toHaveLength(launchCommands);

    await pane.advance(1_000);
    await prompt();
    expect(pane.written.slice(launchCommands)).toEqual(["rm -rf build"]);
  });

  it.each([
    ["without ever taking input", [{ at: 0, foreground: "codex", mode: "line" }]],
    // Codex 0.177.4 with a rejected config: raw for ~300 ms, then the error and an exit.
    ["shortly after entering raw mode", [{ at: 0, foreground: "codex", mode: "line" }, { at: 100, foreground: "codex", mode: "raw" }]],
  ] as Array<[string, Phase[]]>)("reports an agent that exits %s as exited", async (_label, phases) => {
    const pane = launchedPane([...phases, { at: 700, foreground: "shell", mode: "raw", screen: "Error loading configuration\n$ \n" }]);
    await expect(pane.launch()).rejects.toMatchObject({
      code: "exited",
      message: expect.stringContaining("Error loading configuration"),
    });
    expect(pane.elapsed()).toBeLessThan(2_000);
  });

  it("hands over as soon as the agent shows a dialog", async () => {
    const screen = "Do you trust the contents of this directory?\n› 1. Yes, continue\n  2. No, quit\n  Press enter to continue\n";
    const pane = launchedPane([{ at: 0, foreground: "codex", mode: "raw", screen }]);
    await pane.launch();
    expect(pane.elapsed()).toBeLessThan(1_000);
  });

  it("still launches when the terminal mode cannot be read, after a longer run", async () => {
    const pane = launchedPane([{ at: 0, foreground: "codex", mode: "unknown" }]);
    await pane.launch();
    expect(pane.elapsed()).toBeGreaterThanOrEqual(3_000);
  });
});
