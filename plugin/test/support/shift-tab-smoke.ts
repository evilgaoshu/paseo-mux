import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { hashGuardedScreen } from "../../server/backend/guarded-write.js";
import type { PaneBackend } from "../../server/backend/pane-backend.js";
import {
  GuardedSendKeysResultSchema,
  PaneProcessInfoResultSchema,
  PaneReadResultSchema,
  WorkspaceCreatedResultSchema,
} from "../../server/backend/protocol.js";

const SCREEN = { source: "visible", strip_ansi: false } as const;

/**
 * A guarded `shift+tab` must reach a real program as exactly one back-tab (`ESC [ Z`), checked against the styled screen
 * the way a permission-mode switch does it (#589). A stale screen or another PID must write nothing.
 */
export async function expectGuardedShiftTab(client: Pick<PaneBackend, "request">, workDir: string): Promise<void> {
  const script = join(workDir, "shift-tab-probe.mjs");
  await writeFile(
    script,
    [
      "process.stdin.setRawMode(true);",
      'let got = "";',
      'const draw = () => process.stdout.write("\\x1b[2J\\x1b[H\\x1b[2mprobe pid=" + process.pid + "\\x1b[0m\\r\\ngot=" + JSON.stringify(got) + "\\r\\n");',
      'process.stdin.on("data", (data) => { got += data.toString(); draw(); });',
      "draw();",
    ].join("\n"),
    "utf8",
  );
  const created = WorkspaceCreatedResultSchema.parse(await client.request("workspace.create", { cwd: workDir, label: "shift-tab" }));
  const paneId = created.root_pane.pane_id;
  const read = async () => PaneReadResultSchema.parse(await client.request("pane.read", { pane_id: paneId, ...SCREEN })).read.text;
  const until = async (ready: (screen: string) => boolean): Promise<string> => {
    let screen = "";
    for (let i = 0; i < 100; i++) {
      screen = await read();
      if (ready(screen)) return screen;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`screen did not settle: ${JSON.stringify(screen)}`);
  };
  const press = async (screen: string, pid: number) =>
    GuardedSendKeysResultSchema.parse(
      await client.request("pane.guarded_send_keys", {
        pane_id: paneId, keys: ["shift+tab"], expected_pid: pid,
        expected_screen_hash: hashGuardedScreen(screen, "raw"), screen: SCREEN, screen_hash_mode: "raw",
      }),
    );
  try {
    await client.request("pane.send_text", { pane_id: paneId, text: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}` });
    await client.request("pane.send_keys", { pane_id: paneId, keys: ["enter"] });
    const idle = await until((screen) => screen.includes('got=""') && /probe pid=\d+/.test(screen));
    // The backend may still name the shell, or nothing, right after the launch.
    const pid = Number(/probe pid=(\d+)/.exec(idle)![1]);
    const foreground = async () =>
      PaneProcessInfoResultSchema.parse(await client.request("pane.process_info", { pane_id: paneId })).process_info.foreground_process_group_id;
    for (let i = 0; i < 50 && (await foreground()) !== pid; i++) await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await foreground()).toBe(pid);

    expect(await press(`${idle} stale`, pid)).toMatchObject({ type: "rejected" });
    expect(await press(idle, pid + 1)).toMatchObject({ type: "rejected" });
    expect(await read()).toContain('got=""');

    expect(await press(idle, pid)).toMatchObject({ type: "ok" });
    const after = await until((screen) => !screen.includes('got=""'));
    expect(after).toContain('got="\\u001b[Z"');
  } finally {
    await client.request("workspace.close", { workspace_id: created.workspace.workspace_id }).catch(() => undefined);
  }
}
