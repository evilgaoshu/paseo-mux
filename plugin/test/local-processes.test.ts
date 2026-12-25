import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { listLocalProcesses, parseLocalProcesses, readLocalProcessCwd, readLocalProcessEnv } from "../server/backend/local-processes.js";

let procRoot: string;
beforeEach(async () => { procRoot = await mkdtemp(join(tmpdir(), "local-proc-")); });
afterEach(() => rm(procRoot, { recursive: true, force: true }));

async function fakeProc(pid: number, stat: string, cmdline: string) {
  await mkdir(join(procRoot, String(pid)));
  await writeFile(join(procRoot, String(pid), "stat"), stat);
  await writeFile(join(procRoot, String(pid), "cmdline"), cmdline);
}

it("lists live processes from /proc, also with spaces and brackets in the name, without zombies", async () => {
  await fakeProc(10, "10 (my (odd) app) S 7 10 10 0", "my app\0--flag\0with space\0");
  await fakeProc(11, "11 (gone) Z 7 11 11 0", "");
  await mkdir(join(procRoot, "12")); // exited while the table was read
  await mkdir(join(procRoot, "self"));
  expect(await listLocalProcesses({ platform: "linux", procRoot, uid: 0 })).toEqual([
    { pid: 10, ppid: 7, name: "my (odd) app", argv: ["my app", "--flag", "with space"] },
  ]);
});

it("skips other users' processes", async () => {
  await fakeProc(10, "10 (a) S 7 10 10 0", "a\0");
  const uid = process.getuid!() + 1;
  await expect(listLocalProcesses({ platform: "linux", procRoot, uid })).rejects.toThrow(/could not be read/);
  expect(parseLocalProcesses("  10 1 501 S+ claude claude --resume x\n 11 1 502 S codex codex\n 12 1 501 Z claude (claude)\n", 501)).toEqual([
    { pid: 10, ppid: 1, name: "claude", argv: ["claude", "--resume", "x"] },
  ]);
});

it("an empty, unreadable or failed process table is an error, not 'nothing runs'", async () => {
  await expect(listLocalProcesses({ platform: "linux", procRoot, uid: 0 })).rejects.toThrow();
  await expect(listLocalProcesses({ platform: "linux", procRoot: join(procRoot, "none"), uid: 0 })).rejects.toThrow();
  await expect(listLocalProcesses({ platform: "darwin", uid: 501, execFile: async () => ({ stdout: "" }) })).rejects.toThrow();
  await expect(listLocalProcesses({ platform: "darwin", uid: 501, execFile: async () => { throw new Error("timeout"); } })).rejects.toThrow("timeout");
});

it("reads the folder and environment of one process, or null", async () => {
  await fakeProc(10, "10 (a) S 7 10 10 0", "a\0");
  await symlink("/work", join(procRoot, "10", "cwd"));
  await writeFile(join(procRoot, "10", "environ"), "HOME=/h\0EMPTY=\0bad\0A=b=c\0");
  const deps = { platform: "linux" as const, procRoot };
  expect(await readLocalProcessCwd(10, deps)).toBe("/work");
  expect(await readLocalProcessEnv(10, deps)).toEqual({ HOME: "/h", EMPTY: "", A: "b=c" });
  expect(await readLocalProcessCwd(11, deps)).toBeNull();
  expect(await readLocalProcessEnv(11, deps)).toBeNull();
  expect(await readLocalProcessCwd(10, { platform: "darwin", execFile: async () => ({ stdout: "p10\nfcwd\nn/work\n" }) })).toBe("/work");
});
