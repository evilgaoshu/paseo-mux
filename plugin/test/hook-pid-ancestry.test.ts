import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { liveForegroundPids, listHookIntegrations, readHookSessionRecord } from "../server/backend/hook-store.js";
import { createAgentProbeTable } from "../server/backend/agent-probes.js";
import type { PaneProcessInfo } from "../server/backend/protocol.js";
import { resolveLayeredSessionRef } from "../server/backend/session-ref.js";
import { resolveHcSessionRef } from "../server/herdr-core/session-resolve.js";
import { readTmuxSessionHook } from "../server/tmux/hooks.js";
import { buildShellHookScript } from "../scripts/install-tmux-hooks.mjs";
import { HOOK_EVENTS_MARKER, HOOK_PID_ANCESTRY_MARKER, HOOK_SCRIPT_NAME, PI_HOOK_EXT_NAME, TMUX_HOOK_MARKER } from "../shared/persisted-names.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "hook-pid-ancestry-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const OLD_SESSION = "11111111-1111-4111-8111-111111111111";
const NEW_SESSION = "22222222-2222-4222-8222-222222222222";

function proc(pgid: number, members: number[] = [pgid]): PaneProcessInfo {
  return {
    pane_id: "tmux:%7",
    shell_pid: 100,
    foreground_process_group_id: pgid,
    tty: "/dev/pts/7",
    foreground_processes: members.map((pid) => ({
      pid,
      name: "claude",
      argv0: "claude",
      argv: ["claude"],
      cmdline: "claude",
      cwd: "/repo",
    })),
  };
}

async function writeRecord(filePath: string, record: Record<string, unknown>): Promise<void> {
  await mkdir(join(filePath, ".."), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(record)}\n`);
}

describe("hook record pid ancestry", () => {
  it("collects the foreground group id and members as live pids", () => {
    expect(liveForegroundPids(proc(500, [500, 501]))).toEqual(new Set([500, 501]));
    expect(liveForegroundPids({ foreground_process_group_id: null, foreground_processes: [] })).toBeNull();
    expect(liveForegroundPids(undefined)).toBeNull();
  });

  it("accepts a record only while one of its ancestors is a live foreground pid", async () => {
    const filePath = join(dir, "pane-7.json");
    const read = (livePids?: ReadonlySet<number> | null) =>
      readHookSessionRecord({ filePath, idField: "paneId", expectedId: "%7", sourcePrefix: "tmux", livePids });
    const expected = { source: "tmux:claude", agent: "claude", kind: "id", value: OLD_SESSION };

    // Hook shell 4001 -> `sh -c` 4000 -> agent 3000 -> pane shell 100.
    await writeRecord(filePath, { paneId: "%7", agent: "claude", kind: "id", value: OLD_SESSION, pid: 4001, ancestors: [4001, 4000, 3000, 100] });
    expect(await read(new Set([3000]))).toEqual(expected);
    // The agent exited and a new one (pgid 3500) runs in the same pane: the record is stale.
    expect(await read(new Set([3500]))).toBeNull();
    // Without live pids there is nothing to compare against.
    expect(await read(null)).toEqual(expected);
    expect(await read(undefined)).toEqual(expected);

    // Malformed ancestors are rejected outright.
    for (const ancestors of [[], ["3000"], [-1], [1.5], "3000", Array.from({ length: 65 }, (_, i) => i + 2)]) {
      await writeRecord(filePath, { paneId: "%7", agent: "claude", kind: "id", value: OLD_SESSION, ancestors });
      expect(await read(new Set([3000]))).toBeNull();
    }

    // Records from hooks installed before `ancestors` existed keep working (their `pid` is the hook's own shell).
    await writeRecord(filePath, { paneId: "%7", agent: "claude", kind: "id", value: OLD_SESSION, pid: 4001 });
    expect(await read(new Set([3500]))).toEqual(expected);
  });

  it("lets the argv and pid layers decide when the hook record belongs to an exited process", async () => {
    const stateDir = join(dir, "tmux-sessions");
    await writeRecord(join(stateDir, "pane-7.json"), {
      paneId: "%7",
      agent: "claude",
      kind: "id",
      value: OLD_SESSION,
      ancestors: [4001, 3000, 100],
    });
    const probes = createAgentProbeTable([
      {
        kind: "claude",
        isProcess: () => true,
        readPidSessionId: async (pid) => (pid === 3500 ? NEW_SESSION : null),
      },
    ]);
    const resolve = (fg: PaneProcessInfo, argv: string[] = ["claude"]) =>
      resolveLayeredSessionRef({
        agentKind: "claude",
        argvSourcePrefix: "tmux",
        isLocal: true,
        readHook: (livePids) => readTmuxSessionHook("%7", { stateDir }, livePids),
        foregroundArgv: argv,
        proc: fg,
        probes,
      });

    // The process that wrote the record is still the foreground job: the hook layer wins.
    expect(await resolve(proc(3000))).toMatchObject({ source: "tmux:claude", value: OLD_SESSION });
    // A new agent in the same pane: the stale record is ignored and the pid reader resolves the new session.
    expect(await resolve(proc(3500))).toEqual({ source: "tmux:claude-pid", agent: "claude", kind: "id", value: NEW_SESSION });
    // ... or its argv names the session it resumed.
    expect(await resolve(proc(3600), ["claude", "--resume", "33333333-3333-4333-8333-333333333333"])).toMatchObject({
      source: "tmux:claude",
      value: "33333333-3333-4333-8333-333333333333",
    });
  });

  it("checks herdr-core hook records against the reported foreground pid", async () => {
    const hookStateDir = join(dir, "hc-sessions");
    const fakeHome = join(dir, "home");
    await mkdir(join(fakeHome, ".claude", "sessions"), { recursive: true });
    await writeFile(
      join(fakeHome, ".claude", "sessions", "3500.json"),
      JSON.stringify({ pid: 3500, sessionId: NEW_SESSION, cwd: "/repo" }),
    );
    await writeRecord(join(hookStateDir, "addr-t6.json"), {
      address: "t6",
      agent: "claude",
      kind: "id",
      value: OLD_SESSION,
      ancestors: [4001, 3000, 100],
    });
    const opts = { hookStateDir, hcStateDir: join(dir, "hc-state"), home: fakeHome, env: {} };

    expect(
      await resolveHcSessionRef({ address: "t6", agentKind: "claude", foregroundPid: 3000, foregroundArgv: ["claude"] }, opts),
    ).toMatchObject({ source: "hc:claude", value: OLD_SESSION });
    expect(
      await resolveHcSessionRef({ address: "t6", agentKind: "claude", foregroundPid: 3500, foregroundArgv: ["claude"] }, opts),
    ).toMatchObject({ source: "herdr-core:claude-pid", value: NEW_SESSION });
  });

  it("the installed hook records its parent chain through intermediate shells", async () => {
    const scriptPath = join(dir, HOOK_SCRIPT_NAME);
    await writeFile(scriptPath, buildShellHookScript({ agent: "claude", idFields: ["session_id"], pathFields: [] }), { mode: 0o755 });
    const stateDir = join(dir, "tmux-sessions");
    // `; :` keeps the outer shell from exec-ing the hook, so the chain is python -> hook sh -> sh -c -> this process.
    await new Promise<void>((resolve, reject) => {
      const child = execFile(
        "/bin/sh",
        ["-c", `/bin/sh '${scriptPath}'; :`],
        { env: { PATH: process.env.PATH, HOME: dir, TMUX_PANE: "%7", PASEO_MUX_TMUX_STATE_DIR: stateDir } },
        (err) => (err ? reject(err) : resolve()),
      );
      child.stdin?.end(JSON.stringify({ session_id: OLD_SESSION }));
    });

    const record = JSON.parse(await readFile(join(stateDir, "pane-7.json"), "utf8")) as { pid: number; ancestors: number[] };
    expect(record.ancestors[0]).toBe(record.pid);
    // hook sh, the intermediate `sh -c`, then the process that ran it.
    expect(record.ancestors.indexOf(process.pid)).toBeGreaterThanOrEqual(2);

    expect(await readTmuxSessionHook("%7", { stateDir }, new Set([process.pid]))).toMatchObject({ value: OLD_SESSION });
    expect(await readTmuxSessionHook("%7", { stateDir }, new Set([2 ** 22 + 12345]))).toBeNull();
  });

  it("reports hooks that do not record ancestry (or Claude lifecycle events) as outdated", async () => {
    const fakeHome = join(dir, "home");
    await mkdir(join(fakeHome, ".claude", "hooks"), { recursive: true });
    await mkdir(join(fakeHome, ".codex", "hooks"), { recursive: true });
    await mkdir(join(fakeHome, ".pi", "agent", "extensions"), { recursive: true });
    // Older Claude hook with ancestry marker only must now report as outdated so re-running installer upgrades it.
    await writeFile(join(fakeHome, ".claude", "hooks", HOOK_SCRIPT_NAME), `# ${TMUX_HOOK_MARKER}\n# ${HOOK_PID_ANCESTRY_MARKER}\n`);
    await writeFile(join(fakeHome, ".codex", "hooks", HOOK_SCRIPT_NAME), `# ${TMUX_HOOK_MARKER}\n# ${HOOK_PID_ANCESTRY_MARKER}\n`);
    await writeFile(join(fakeHome, ".pi", "agent", "extensions", PI_HOOK_EXT_NAME), `// ${TMUX_HOOK_MARKER}\n`);

    const beforeUpgrade = await listHookIntegrations("tmux hook", { home: fakeHome, env: {} });
    expect(beforeUpgrade.find((i) => i.target === "claude")).toMatchObject({ state: "outdated" });
    expect(beforeUpgrade.find((i) => i.target === "codex")).toMatchObject({ state: "current" });
    expect(beforeUpgrade.find((i) => i.target === "pi")).toMatchObject({ state: "outdated" });
    expect(beforeUpgrade.find((i) => i.target === "antigravity-cli")).toMatchObject({ state: "not_installed" });

    // Upgraded Claude hook carrying both markers reports current.
    await writeFile(
      join(fakeHome, ".claude", "hooks", HOOK_SCRIPT_NAME),
      `# ${TMUX_HOOK_MARKER}\n# ${HOOK_PID_ANCESTRY_MARKER}\n# ${HOOK_EVENTS_MARKER}\n`,
    );
    const afterUpgrade = await listHookIntegrations("tmux hook", { home: fakeHome, env: {} });
    expect(afterUpgrade.find((i) => i.target === "claude")).toMatchObject({ state: "current" });
    expect(buildShellHookScript({ agent: "claude", idFields: ["session_id"] })).toContain(HOOK_EVENTS_MARKER);
    expect(buildShellHookScript({ agent: "codex", idFields: ["session_id"] })).toContain(HOOK_PID_ANCESTRY_MARKER);
  });
});
