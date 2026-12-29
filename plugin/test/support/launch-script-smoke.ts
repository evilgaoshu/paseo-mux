import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, vi } from "vitest";
import type { PaneBackend } from "../../server/backend/pane-backend.js";
import { PaneProcessInfoResultSchema, PaneReadResultSchema, WorkspaceCreatedResultSchema } from "../../server/backend/protocol.js";

/**
 * A script named like the agent runs a fake agent without `exec` and goes on after it exits, first in `sleep` and then
 * in `read`: in neither state may anything be typed, and `read` must get only the Enter this test sends itself.
 */
export async function expectNothingTypedOnceOnlyTheScriptIsLeft(client: PaneBackend, workDir: string): Promise<void> {
  const root = await mkdtemp(join(workDir, "script-"));
  const packageDir = join(root, "@anthropic-ai", "claude-code");
  await mkdir(packageDir, { recursive: true });
  const agentPath = join(packageDir, "cli.mjs");
  const logPath = join(root, "typed.log");
  await writeFile(logPath, "", "utf8");
  await writeFile(
    agentPath,
    [
      'import { appendFileSync } from "node:fs";',
      'let buf = "";',
      "process.stdin.setRawMode(true);",
      'process.stdin.setEncoding("utf8");',
      // The status report stays behind when the agent exits, as after a crash.
      'process.stdout.write("\\x1b]7501;app=claude:state=idle\\x1b\\\\FAKE AGENT READY\\n");',
      'process.stdin.on("data", (chunk) => {',
      '  for (const ch of chunk.replace(/\\x1b\\[20[01]~/g, "")) {',
      '    if (ch !== "\\r") { buf += ch; continue; }',
      `    appendFileSync(${JSON.stringify(logPath)}, buf + "\\n");`,
      '    if (buf === "quit") process.exit(0);',
      '    buf = "";',
      "  }",
      "});",
    ].join("\n"),
    "utf8",
  );
  const wrapper = join(root, "claude");
  await writeFile(
    wrapper,
    [
      "#!/bin/sh",
      `'${process.execPath}' '${agentPath}'`,
      "echo SCRIPT SLEEPING",
      "sleep 6",
      "echo SCRIPT READING",
      "read -r line",
      `echo "read:$line" >> '${logPath}'`,
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(wrapper, 0o755);

  const created = WorkspaceCreatedResultSchema.parse(await client.createWorkspace({ cwd: root, label: "script" }));
  const paneId = created.root_pane.pane_id;
  const visible = async () =>
    PaneReadResultSchema.parse(await client.readPane(paneId, { source: "visible", stripAnsi: true })).read.text;
  const screenShows = (text: string) =>
    vi.waitFor(async () => expect(await visible()).toContain(text), { timeout: 10_000, interval: 100 });
  const typed = (expected: string) =>
    vi.waitFor(async () => expect(await readFile(logPath, "utf8")).toBe(expected), { timeout: 10_000, interval: 100 });
  try {
    await client.sendText(paneId, `'${wrapper}'`, {}, false);
    await client.paneSendKeys(paneId, ["Enter"]);
    await screenShows("FAKE AGENT READY");
    // herdr-core can report the new foreground process a moment after the agent's first output.
    const pid = await vi.waitFor(
      async () => {
        const info = PaneProcessInfoResultSchema.parse(await client.paneProcessInfo(paneId)).process_info;
        const leader = info.foreground_processes.find((p) => p.pid === info.foreground_process_group_id);
        expect(leader?.argv?.join(" ")).toContain(wrapper);
        return leader!.pid;
      },
      { timeout: 10_000, interval: 100 },
    );
    const prompt = (text: string) =>
      client.request("agent.prompt", { target: paneId, text, expected_pid: pid, allowWorking: true });

    await prompt("hello through the script");
    await typed("hello through the script\n");
    // Typed rather than prompted: herdr-core answers `agent.prompt` only once the turn is over, after the `sleep`.
    await client.sendText(paneId, "quit", {}, false);
    await client.paneSendKeys(paneId, ["Enter"]);

    for (const state of ["SCRIPT SLEEPING", "SCRIPT READING"]) {
      await screenShows(state);
      const refused = { code: "agent_not_ready" };
      await expect(prompt("rm -rf build")).rejects.toMatchObject(refused);
      await expect(client.sendText(paneId, "rm -rf build", { expectedPid: pid }, false)).rejects.toMatchObject(refused);
      await expect(client.paneSendKeys(paneId, ["Enter"], { expectedPid: pid })).rejects.toMatchObject(refused);
      // The refusals above must have met this state, not the next one.
      if (state === "SCRIPT SLEEPING") expect(await visible()).not.toContain("SCRIPT READING");
    }
    await client.paneSendKeys(paneId, ["Enter"]);
    await typed("hello through the script\nquit\nread:\n");
  } finally {
    await client.closeWorkspace(created.workspace.workspace_id).catch(() => undefined);
  }
}
