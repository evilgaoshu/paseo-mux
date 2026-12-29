import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface FakeAgentLaunchRecord {
  pid: number;
  argv: string[];
}

export interface DirtyModeFakeCodex {
  binDir: string;
  logPath: string;
  readLaunches(): Promise<FakeAgentLaunchRecord[]>;
}

/** First line the fake TUI draws, once its terminal modes are set. */
export const DIRTY_FAKE_CODEX_READY = "Fake Codex Dirty Modes";

/**
 * Create an isolated fake `codex` executable that mimics Codex CLI's dirty terminal mode footprint:
 * - enters raw mode
 * - enables bracketed paste (`\x1b[?2004h`), Kitty keyboard protocol (`\x1b[>7u` and `\x1b[>15u`,
 *   including flag 8 report-all-keys), xterm `modifyOtherKeys=2` (`\x1b[>4;2m`), and alternate screen
 *   (`\x1b[?1049h`)
 * - emits OSC 7501 idle status and a minimal Codex idle prompt so herdr-core, Rex, and tmux detect it
 * - exits immediately on `SIGTERM` with ZERO terminal-mode cleanup (default OS signal disposition).
 *
 * Uses a tiny `#!/bin/sh` `exec` shim pointing at `process.execPath` + `<implDir>/codex` so it works
 * across macOS/Linux without shebang length limits or PATH assumptions, while `argv` matches
 * `codexAdapter.isOccupant` (`node .../codex ...`).
 */
export async function createDirtyModeFakeCodex(
  rootDir: string,
  { startupDelayMs = 0 }: { startupDelayMs?: number } = {},
): Promise<DirtyModeFakeCodex> {
  const binDir = join(rootDir, "dirty-codex-bin");
  const implDir = join(rootDir, "dirty-codex-impl");
  const logPath = join(rootDir, "dirty-codex-launches.jsonl");
  await Promise.all([mkdir(binDir, { recursive: true }), mkdir(implDir, { recursive: true })]);
  await writeFile(logPath, "", "utf8");

  const jsPath = join(implDir, "codex");
  const jsSource = [
    'const { appendFileSync } = require("node:fs");',
    `const logPath = ${JSON.stringify(logPath)};`,
    'appendFileSync(logPath, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) }) + "\\n", "utf8");',
    "if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {",
    "  try { process.stdin.setRawMode(true); } catch {}",
    "}",
    "process.stdin.resume();",
    // A slow TUI start: the process is visible before it has written anything to the terminal.
    "setTimeout(() => {",
    // Enable all dirty modes real Codex enables (plus Kitty flag 15 / report-all-keys for Enter defense).
    // Do NOT install a SIGTERM handler: exit with 0 cleanup bytes written.
    'process.stdout.write("\\x1b[?1049h\\x1b[?2004h\\x1b[>7u\\x1b[>15u\\x1b[>4;2m\\x1b[?1004h");',
    'process.stdout.write("\\x1b]7501;app=codex:state=idle\\x1b\\\\");',
    `process.stdout.write("\\x1b[2J\\x1b[H${DIRTY_FAKE_CODEX_READY}\\n› \\n");`,
    `}, ${startupDelayMs});`,
    "setInterval(() => {}, 30_000);",
  ].join("\n");
  await writeFile(jsPath, jsSource + "\n", "utf8");

  const wrapperPath = join(binDir, "codex");
  const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  await writeFile(wrapperPath, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(jsPath)} "$@"\n`, "utf8");
  await chmod(wrapperPath, 0o755);

  return {
    binDir,
    logPath,
    async readLaunches(): Promise<FakeAgentLaunchRecord[]> {
      const raw = await readFile(logPath, "utf8").catch(() => "");
      return raw
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line) as FakeAgentLaunchRecord);
    },
  };
}
