import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// The e2e suites rely on `test/support/fake-pi.cjs` ending an aborted turn the way real Pi does: an assistant message with
// `stopReason: "aborted"` (pi-agent-core `Agent.handleRunFailure`). Without it the plugin has no end row to read after a
// Stop, takes longer than Paseo's 2 s cancel window to give up on the turn, and the next message is refused as busy (#521).
const FAKE_PI = new URL("./support/fake-pi.cjs", import.meta.url).pathname;
const dirs: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function waitFor<T>(label: string, fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await Promise.resolve(fn()).catch(() => undefined);
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function jsonlEntries(dir: string): Promise<Array<{ id: string; parentId: string | null; message?: { role?: string; stopReason?: string; content?: unknown } }>> {
  const root = join(dir, "agent", "sessions");
  const found: string[] = [];
  for (const sub of await readdir(root).catch(() => [])) {
    for (const f of await readdir(join(root, sub)).catch(() => [])) if (f.endsWith(".jsonl")) found.push(join(root, sub, f));
  }
  if (found.length === 0) return [];
  const raw = await readFile(found[0] as string, "utf8");
  return raw.split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === "message");
}

describe("fake Pi abort (#521)", () => {
  it("records an aborted assistant message when Esc stops a running turn, and none when idle", async () => {
    const dir = await realpath(await mkdtemp(join(await realpath(new URL("../node_modules/", import.meta.url)), "fake-pi-abort-")));
    dirs.push(dir);
    await mkdir(join(dir, "agent"), { recursive: true });
    const eventLog = join(dir, "events.jsonl");
    const child = spawn(process.execPath, [FAKE_PI], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: join(dir, "agent"), FAKE_PI_EVENT_LOG: eventLog },
      stdio: ["pipe", "ignore", "ignore"],
    });
    children.push(child);
    const events = async () =>
      (await readFile(eventLog, "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as { event: string; text?: string });
    await waitFor("fake pi started", async () => ((await events()).some((e) => e.event === "session_init") ? true : undefined));

    // Esc while idle changes nothing.
    child.stdin?.write("\x1b");
    await new Promise((r) => setTimeout(r, 150));
    expect((await events()).some((e) => e.event === "stdin_abort")).toBe(false);

    child.stdin?.write("SLOW:30000 hold\r");
    await waitFor("slow turn started", async () => ((await events()).some((e) => e.event === "turn_started") ? true : undefined));
    child.stdin?.write("\x1b");
    await waitFor("abort logged", async () => ((await events()).some((e) => e.event === "stdin_abort") ? true : undefined));

    const entries = await waitFor("aborted row", async () => {
      const list = await jsonlEntries(dir);
      return list.some((e) => e.message?.stopReason === "aborted") ? list : undefined;
    });
    expect(entries.map((e) => `${e.message?.role}:${e.message?.stopReason ?? ""}`)).toEqual(["user:", "assistant:aborted"]);
    expect(entries[1]?.parentId).toBe(entries[0]?.id);
    expect((await events()).some((e) => e.event === "turn_completed")).toBe(false);
    expect(existsSync(eventLog)).toBe(true);
  }, 20_000);
});
