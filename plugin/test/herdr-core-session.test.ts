import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  hcAttachArgs,
  hcAttachCommand,
  HC_ID_PREFIX,
  hcMachineOfAddress,
  isHerdrCoreId,
  isRemoteHcAddress,
  isValidHcMachine,
  parseHcPaneId,
  parseHcTabId,
  parseHcTabTarget,
  parseHcWorkspaceId,
  parseHcWorkspaceTarget,
  sanitizeHcAddrFilename,
  toHcPaneId,
  toHcTabId,
  toHcWorkspaceId,
} from "../server/herdr-core/ids.js";
import {
  clearHcSessionHook,
  extractSessionRefFromArgv,
  readHcPersistedResumeRef,
  readHcSessionHook,
  resolveHcSessionRef,
  writeHcSessionHook,
} from "../server/herdr-core/session-resolve.js";
import { buildShellHookScript, main as runInstallHooks } from "../scripts/install-tmux-hooks.mjs";

function runHookScript(scriptPath: string, env: NodeJS.ProcessEnv, stdinPayload: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = execFile("/bin/sh", [scriptPath], { env }, (err) => (err ? reject(err) : resolve()));
    child.stdin?.on("error", () => {
      // Ignore EPIPE when the hook exits early (e.g. HERDR_ENV=1 no-op).
    });
    child.stdin?.end(stdinPayload);
  });
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "hc-session-test-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("herdr-core ID helpers", () => {
  it("namespaces, validates, and builds safe attach argv for local and remote addresses", () => {
    expect(HC_ID_PREFIX).toBe("hc:");
    expect(isHerdrCoreId("hc:t6")).toBe(true);
    expect(isHerdrCoreId("tmux:%1")).toBe(false);

    expect(toHcPaneId("t6")).toBe("hc:t6");
    expect(toHcPaneId("box/t7")).toBe("hc:box/t7");
    expect(parseHcPaneId("hc:t6")).toBe("t6");
    expect(parseHcPaneId("hc:box/t7")).toBe("box/t7");
    expect(parseHcPaneId("hc:../bad")).toBeNull();
    expect(parseHcPaneId("hc:-flag")).toBeNull();
    expect(parseHcPaneId("hc:a/b/c")).toBeNull();
    expect(parseHcPaneId("hc:t1;rm -rf /")).toBeNull();
    expect(parseHcPaneId("hc:ws:default")).toBeNull();

    expect(toHcWorkspaceId("space-1")).toBe("hc:ws:space-1");
    expect(parseHcWorkspaceId("hc:ws:space-1")).toBe("space-1");
    expect(toHcTabId("space-1", "tab-2")).toBe("hc:tab:space-1:tab-2");
    expect(parseHcTabId("hc:tab:space-1:tab-2")).toEqual({ spaceId: "space-1", tabId: "tab-2" });

    expect(sanitizeHcAddrFilename("box/t7")).toBe("addr-box__t7");
    expect(hcAttachArgs("hc:t6")).toEqual(["attach", "t6"]);
    expect(hcAttachArgs("hc:box/t7")).toEqual(["attach", "box/t7"]);
    expect(hcAttachCommand("hc:t6")).toBe("herdr-core attach t6");
    expect(() => hcAttachArgs("hc:../bad")).toThrow("Invalid herdr-core terminal id");
  });

  it("encodes and parses remote machine dimensions on workspace and tab IDs while preserving local IDs", () => {
    expect(isValidHcMachine("homelab")).toBe(true);
    expect(isValidHcMachine("pi-4_box.lan")).toBe(true);
    expect(isValidHcMachine("ws")).toBe(true);
    expect(isValidHcMachine("")).toBe(false);
    expect(isValidHcMachine("-flag")).toBe(false);
    expect(isValidHcMachine("a..b")).toBe(false);
    expect(isValidHcMachine("a/b")).toBe(false);
    expect(isValidHcMachine("box:1")).toBe(false);

    expect(hcMachineOfAddress("t6")).toBeNull();
    expect(hcMachineOfAddress("hc:t6")).toBeNull();
    expect(hcMachineOfAddress("homelab/t7")).toBe("homelab");
    expect(hcMachineOfAddress("hc:homelab/t7")).toBe("homelab");
    expect(hcMachineOfAddress("hc:ws/t7")).toBe("ws");
    expect(hcMachineOfAddress("hc:homelab/ws:default")).toBeNull();
    expect(isRemoteHcAddress("hc:homelab/ws:default")).toBe(false);
    expect(isRemoteHcAddress("hc:homelab/tab:default:main")).toBe(false);

    // Local workspace/tab IDs stay unchanged
    expect(toHcWorkspaceId("default")).toBe("hc:ws:default");
    expect(toHcWorkspaceId("default", null)).toBe("hc:ws:default");
    expect(toHcWorkspaceId("default", "")).toBe("hc:ws:default");
    expect(toHcWorkspaceId("hc:ws:default")).toBe("hc:ws:default");
    expect(parseHcWorkspaceTarget("hc:ws:default")).toEqual({ machine: null, spaceId: "default" });
    expect(parseHcWorkspaceTarget("default")).toEqual({ machine: null, spaceId: "default" });
    expect(parseHcWorkspaceId("default")).toBe("default");
    expect(toHcTabId("default", "main")).toBe("hc:tab:default:main");
    expect(toHcTabId("default", "main", null)).toBe("hc:tab:default:main");
    expect(parseHcTabTarget("hc:tab:default:main")).toEqual({ machine: null, spaceId: "default", tabId: "main" });

    // Remote workspace/tab IDs mirror hc:<machine>/...
    expect(toHcWorkspaceId("default", "homelab")).toBe("hc:homelab/ws:default");
    expect(toHcWorkspaceId("hc:homelab/ws:default")).toBe("hc:homelab/ws:default");
    expect(toHcWorkspaceId("hc:ws:default", "homelab")).toBe("hc:homelab/ws:default");
    expect(toHcWorkspaceId("hc:homelab/ws:default", null)).toBe("hc:ws:default");
    expect(toHcWorkspaceId("default", "ws")).toBe("hc:ws/ws:default");
    expect(parseHcWorkspaceTarget("hc:homelab/ws:default")).toEqual({ machine: "homelab", spaceId: "default" });
    expect(parseHcWorkspaceTarget("hc:pi-4_box.lan/ws:sp0123456789ab")).toEqual({
      machine: "pi-4_box.lan",
      spaceId: "sp0123456789ab",
    });
    expect(parseHcWorkspaceTarget("hc:ws/ws:default")).toEqual({ machine: "ws", spaceId: "default" });
    expect(parseHcWorkspaceId("hc:homelab/ws:default")).toBe("default");

    expect(toHcTabId("default", "main", "homelab")).toBe("hc:homelab/tab:default:main");
    expect(toHcTabId("default", "main", "tab")).toBe("hc:tab/tab:default:main");
    expect(parseHcTabTarget("hc:homelab/tab:default:main")).toEqual({
      machine: "homelab",
      spaceId: "default",
      tabId: "main",
    });
    expect(parseHcTabTarget("hc:tab/tab:default:main")).toEqual({
      machine: "tab",
      spaceId: "default",
      tabId: "main",
    });
    expect(parseHcTabId("hc:homelab/tab:default:main")).toEqual({ spaceId: "default", tabId: "main" });

    // Terminal parser must never accept workspace or tab IDs (local or remote)
    expect(parseHcPaneId("hc:homelab/ws:default")).toBeNull();
    expect(parseHcPaneId("hc:homelab/tab:default:main")).toBeNull();
    expect(parseHcPaneId("hc:ws/ws:default")).toBeNull();

    // Reject malformed, traversal, cross-namespace, and multi-slash IDs
    for (const bad of [
      "",
      "hc:",
      "hc:t1",
      "hc:homelab/t1",
      "hc:tab:default:main",
      "hc:homelab/tab:default:main",
      "hc:/ws:default",
      "hc:homelab/ws:",
      "hc:../ws:default",
      "hc:-bad/ws:default",
      "hc:a/b/ws:default",
      "hc:homelab/ws:../etc",
      "hc:ws:default/extra",
      "tmux:ws:$0",
      "rex:session:s1",
    ]) {
      expect(parseHcWorkspaceTarget(bad), `workspace ${bad}`).toBeNull();
      expect(parseHcWorkspaceId(bad), `workspaceId ${bad}`).toBeNull();
    }

    for (const bad of [
      "",
      "hc:",
      "hc:t1",
      "hc:homelab/t1",
      "hc:ws:default",
      "hc:homelab/ws:default",
      "hc:/tab:default:main",
      "hc:homelab/tab:",
      "hc:homelab/tab:default:",
      "hc:homelab/tab::main",
      "hc:homelab/tab:a:b:c",
      "hc:../tab:default:main",
      "hc:-bad/tab:default:main",
      "hc:a/b/tab:default:main",
      "hc:homelab/tab:default:../x",
      "tab:default:main",
    ]) {
      expect(parseHcTabTarget(bad), `tab ${bad}`).toBeNull();
      expect(parseHcTabId(bad), `tabId ${bad}`).toBeNull();
    }

    expect(() => toHcWorkspaceId("default", "../bad")).toThrow("Invalid herdr-core machine");
    expect(() => toHcTabId("default", "main", "-bad")).toThrow("Invalid herdr-core machine");
  });
});

describe("herdr-core 3-layer session resolution & HC_TERMINAL_ID hook script", () => {
  it("extracts sanitized session refs from agent CLI argv and rejects traversal/flags", () => {
    expect(extractSessionRefFromArgv("agy", ["agy", "--dangerously-skip-permissions", "--conversation", "22222222-3333-4444-8555-666666666666"])).toEqual({
      kind: "id",
      value: "22222222-3333-4444-8555-666666666666",
    });
    expect(extractSessionRefFromArgv("claude", ["claude", "--resume=12345678-1234-1234-1234-1234567890ab"])).toEqual({
      kind: "id",
      value: "12345678-1234-1234-1234-1234567890ab",
    });
    expect(extractSessionRefFromArgv("claude", ["claude", "--session-id", "abc12345"])).toEqual({
      kind: "id",
      value: "abc12345",
    });
    expect(extractSessionRefFromArgv("codex", ["codex", "--no-daemon", "resume", "codex-uuid-1234"])).toEqual({
      kind: "id",
      value: "codex-uuid-1234",
    });
    // npm installs run `node .../codex.js resume <id>`: the script path is not the subcommand.
    expect(extractSessionRefFromArgv("codex", ["node", "/usr/lib/node_modules/@openai/codex/bin/codex.js", "resume", "codex-uuid-5678"])).toEqual({
      kind: "id",
      value: "codex-uuid-5678",
    });
    expect(extractSessionRefFromArgv("codex", ["node", "/usr/lib/node_modules/@openai/codex/bin/codex.js", "--model", "o3"])).toBeNull();
    expect(extractSessionRefFromArgv("codex", ["codex", "exec", "resume", "codex-uuid-5678"])).toBeNull();
    expect(extractSessionRefFromArgv("pi", ["pi", "--session", "/home/u/.pi/agent/sessions/s1.jsonl"])).toEqual({
      kind: "path",
      value: "/home/u/.pi/agent/sessions/s1.jsonl",
    });
    expect(extractSessionRefFromArgv("pi", ["pi", "--session", "pi-session-id-9"])).toEqual({
      kind: "id",
      value: "pi-session-id-9",
    });

    // Reject unsafe values
    expect(extractSessionRefFromArgv("agy", ["agy", "--conversation", "../etc/passwd"])).toBeNull();
    expect(extractSessionRefFromArgv("claude", ["claude", "--resume", "--other-flag"])).toBeNull();
    expect(extractSessionRefFromArgv("pi", ["pi", "--session", "/tmp/../etc/passwd"])).toBeNull();
  });

  it("resolves in strict priority: hook > live OSC 7577 resume.words > foreground.argv, and rejects symlinks", async () => {
    const hookStateDir = join(dir, "hc-hooks");
    const hcStateDir = join(dir, "hc-state");
    await mkdir(hcStateDir, { recursive: true });

    // Live PID-matched OSC 7577 record in herdr-core terminals.json
    await writeFile(
      join(hcStateDir, "terminals.json"),
      JSON.stringify({
        terminals: {
          t7: {
            address: "t7",
            resume: {
              words: {
                "96247": {
                  time: 1000,
                  offset: 1,
                  record: { argv: ["pi", "--session", "/home/u/.pi/agent/sessions/from-osc7577.jsonl"] },
                },
              },
            },
          },
        },
      }),
    );

    expect(await readHcPersistedResumeRef("t7", "pi", 96247, { hcStateDir })).toEqual({
      source: "hc:pi",
      agent: "pi",
      kind: "path",
      value: "/home/u/.pi/agent/sessions/from-osc7577.jsonl",
    });

    // Live PID-matched OSC 7577 beats static launch-time foreground.argv (handles in-process session switch)
    expect(
      await resolveHcSessionRef(
        {
          address: "t7",
          agentKind: "pi",
          foregroundPid: 96247,
          foregroundArgv: ["pi", "--session", "/home/u/.pi/agent/sessions/from-argv.jsonl"],
        },
        { hookStateDir, hcStateDir },
      ),
    ).toMatchObject({ value: "/home/u/.pi/agent/sessions/from-osc7577.jsonl" });

    // When this foreground PID has no OSC 7577 entry yet, foreground.argv resolves (never borrows another PID's record)
    expect(
      await resolveHcSessionRef(
        {
          address: "t7",
          agentKind: "pi",
          foregroundPid: 96248,
          foregroundArgv: ["pi", "--session", "/home/u/.pi/agent/sessions/from-argv.jsonl"],
        },
        { hookStateDir, hcStateDir },
      ),
    ).toMatchObject({ value: "/home/u/.pi/agent/sessions/from-argv.jsonl" });

    // Layer 1 (hook) beats live OSC 7577 and foreground.argv
    await writeHcSessionHook(
      { address: "t7", agent: "pi", kind: "path", value: "/home/u/.pi/agent/sessions/from-hook.jsonl" },
      { hookStateDir },
    );
    expect(
      await resolveHcSessionRef(
        {
          address: "t7",
          agentKind: "pi",
          foregroundPid: 96247,
          foregroundArgv: ["pi", "--session", "/home/u/.pi/agent/sessions/from-argv.jsonl"],
        },
        { hookStateDir, hcStateDir },
      ),
    ).toMatchObject({ value: "/home/u/.pi/agent/sessions/from-hook.jsonl" });

    await clearHcSessionHook("t7", { hookStateDir });
    expect(await readHcSessionHook("t7", "pi", { hookStateDir })).toBeNull();

    // Symlink hook file must be rejected
    const outside = join(dir, "outside.json");
    await writeFile(outside, JSON.stringify({ address: "t7", agent: "pi", kind: "id", value: "evil-session" }));
    await mkdir(hookStateDir, { recursive: true });
    await symlink(outside, join(hookStateDir, "addr-t7.json"));
    expect(await readHcSessionHook("t7", "pi", { hookStateDir })).toBeNull();
  });

  it("install-tmux-hooks generated script records HC_TERMINAL_ID into hc-sessions and stays no-op under HERDR_ENV=1", async () => {
    const fakeHome = join(dir, "home");
    const hcState = join(dir, "hc-sessions");
    await mkdir(join(fakeHome, ".claude"), { recursive: true });
    expect(runInstallHooks([], {}, fakeHome)).toBe(0);

    const scriptPath = join(fakeHome, ".claude", "hooks", "paseo-mux-tmux-session.sh");
    const scriptText = buildShellHookScript({ agent: "claude", idFields: ["session_id"], pathFields: [] });
    expect(scriptText).toContain("HC_TERMINAL_ID");

    const payload = JSON.stringify({ session_id: "12345678-1234-1234-1234-1234567890ab" });

    // 1. Inside HERDR_ENV=1 -> strictly no-op even with valid payload
    await runHookScript(
      scriptPath,
      {
        PATH: process.env.PATH,
        HOME: fakeHome,
        HERDR_ENV: "1",
        HC_TERMINAL_ID: "t6",
        PASEO_MUX_HC_STATE_DIR: hcState,
      },
      payload,
    );
    expect(await readHcSessionHook("t6", "claude", { hookStateDir: hcState })).toBeNull();

    // 2. Inside herdr-core (HC_TERMINAL_ID=t6, HERDR_ENV unset) -> writes addr-t6.json
    const tmuxState = join(dir, "tmux-sessions");
    await runHookScript(
      scriptPath,
      {
        PATH: process.env.PATH,
        HOME: fakeHome,
        HC_TERMINAL_ID: "t6",
        TMUX_PANE: "%42",
        PASEO_MUX_HC_STATE_DIR: hcState,
        PASEO_MUX_TMUX_STATE_DIR: tmuxState,
      },
      payload,
    );
    expect(await readHcSessionHook("t6", "claude", { hookStateDir: hcState })).toEqual({
      source: "hc:claude",
      agent: "claude",
      kind: "id",
      value: "12345678-1234-1234-1234-1234567890ab",
    });
    const { readFile } = await import("node:fs/promises");
    const tmuxRec = JSON.parse(await readFile(join(tmuxState, "pane-42.json"), "utf8"));
    expect(tmuxRec).toMatchObject({
      paneId: "%42",
      agent: "claude",
      kind: "id",
      value: "12345678-1234-1234-1234-1234567890ab",
    });
  });

  it("falls back to native ~/.claude/sessions/<foregroundPid>.json when hook and argv are absent", async () => {
    const fakeHome = join(dir, "home-pid");
    const hookStateDir = join(dir, "empty-hooks");
    const hcStateDir = join(dir, "empty-hc-state");
    await mkdir(join(fakeHome, ".claude", "sessions"), { recursive: true });
    await writeFile(
      join(fakeHome, ".claude", "sessions", "537866.json"),
      JSON.stringify({ pid: 537866, sessionId: "33333333-4444-4555-8666-777777777777", cwd: "/repo" }),
    );

    const resolved = await resolveHcSessionRef(
      { address: "t6", agentKind: "claude", foregroundPid: 537866, foregroundArgv: ["claude"] },
      { hookStateDir, hcStateDir, home: fakeHome, env: {} },
    );
    expect(resolved).toEqual({
      source: "herdr-core:claude-pid",
      agent: "claude",
      kind: "id",
      value: "33333333-4444-4555-8666-777777777777",
    });

    // Hook file still takes priority over native PID file
    await writeHcSessionHook(
      { address: "t6", agent: "claude", kind: "id", value: "hook-priority-uuid-1234" },
      { hookStateDir },
    );
    const fromHook = await resolveHcSessionRef(
      { address: "t6", agentKind: "claude", foregroundPid: 537866, foregroundArgv: ["claude"] },
      { hookStateDir, hcStateDir, home: fakeHome, env: {} },
    );
    expect(fromHook?.value).toBe("hook-priority-uuid-1234");
  });

  it("falls back to /proc/<foregroundPid>/fd agy presence lock when hook and argv are absent", async () => {
    const fakeHome = join(dir, "home-agy-pid");
    const procRoot = join(dir, "proc-agy");
    const hookStateDir = join(dir, "empty-agy-hooks");
    const hcStateDir = join(dir, "empty-agy-hc-state");
    const presenceDir = join(fakeHome, ".gemini", "antigravity-cli", "presence");
    const fdDir = join(procRoot, "893877", "fd");
    await mkdir(presenceDir, { recursive: true });
    await mkdir(fdDir, { recursive: true });

    const lockPath = join(presenceDir, "11111111-2222-4333-8444-555555555555.lock");
    await writeFile(lockPath, "");
    await symlink(lockPath, join(fdDir, "81"));

    const resolved = await resolveHcSessionRef(
      { address: "t11", agentKind: "agy", foregroundPid: 893877, foregroundArgv: ["agy"] },
      { hookStateDir, hcStateDir, home: fakeHome, env: {}, procRoot },
    );
    expect(resolved).toEqual({
      source: "herdr-core:agy-pid",
      agent: "agy",
      kind: "id",
      value: "11111111-2222-4333-8444-555555555555",
    });

    // Hook file still takes priority over /proc FD lock fallback
    await writeHcSessionHook(
      { address: "t11", agent: "agy", kind: "id", value: "hook-agy-priority-uuid" },
      { hookStateDir },
    );
    const fromHook = await resolveHcSessionRef(
      { address: "t11", agentKind: "agy", foregroundPid: 893877, foregroundArgv: ["agy"] },
      { hookStateDir, hcStateDir, home: fakeHome, env: {}, procRoot },
    );
    expect(fromHook?.value).toBe("hook-agy-priority-uuid");
  });

  it("falls back to /proc/<foregroundPid>/fd codex rollout or writer lock when hook and argv are absent", async () => {
    const fakeHome = join(dir, "home-codex-pid");
    const procRoot = join(dir, "proc-codex");
    const hookStateDir = join(dir, "empty-codex-hooks");
    const hcStateDir = join(dir, "empty-codex-hc-state");
    const dayDir = join(fakeHome, ".codex", "sessions", "2026", "12", "11");
    const locksDir = join(fakeHome, ".codex", "thread-writer-locks");
    await mkdir(dayDir, { recursive: true });
    await mkdir(locksDir, { recursive: true });

    const rolloutSessionId = "01a263bb-2910-72b1-8c8f-84cb38cfe055";
    const rolloutPath = join(dayDir, `rollout-2026-12-11T07-25-33-${rolloutSessionId}.jsonl`);
    await writeFile(rolloutPath, "{}\n");
    const fdDir1 = join(procRoot, "912345", "fd");
    await mkdir(fdDir1, { recursive: true });
    await symlink(rolloutPath, join(fdDir1, "24"));

    const fromRollout = await resolveHcSessionRef(
      { address: "t12", agentKind: "codex", foregroundPid: 912345, foregroundArgv: ["codex", "--no-daemon"] },
      { hookStateDir, hcStateDir, home: fakeHome, env: {}, procRoot },
    );
    expect(fromRollout).toEqual({
      source: "herdr-core:codex-pid",
      agent: "codex",
      kind: "id",
      value: rolloutSessionId,
    });

    // Bare lock FD with no rollout on disk returns null (avoids cold-start aux lock flips);
    // once its rollout exists on disk, the lock FD resolves it even if the rollout FD is not open.
    const lockSessionId = "01a263bb-2910-72b1-8c8f-111111111111";
    const lockPath = join(locksDir, `${lockSessionId}.lock`);
    await writeFile(lockPath, "");
    const fdDir2 = join(procRoot, "912346", "fd");
    await mkdir(fdDir2, { recursive: true });
    await symlink(lockPath, join(fdDir2, "25"));

    const fromBareLock = await resolveHcSessionRef(
      { address: "t13", agentKind: "codex", foregroundPid: 912346, foregroundArgv: ["codex", "--no-daemon"] },
      { hookStateDir, hcStateDir, home: fakeHome, env: {}, procRoot },
    );
    expect(fromBareLock).toBeNull();

    await writeFile(join(dayDir, `rollout-2026-12-11T07-30-00-${lockSessionId}.jsonl`), "{}\n");
    const fromLock = await resolveHcSessionRef(
      { address: "t13", agentKind: "codex", foregroundPid: 912346, foregroundArgv: ["codex", "--no-daemon"] },
      { hookStateDir, hcStateDir, home: fakeHome, env: {}, procRoot },
    );
    expect(fromLock).toEqual({
      source: "herdr-core:codex-pid",
      agent: "codex",
      kind: "id",
      value: lockSessionId,
    });

    // Layer 2 (argv resume) and Layer 1 (hook) still take priority over Layer 3 PID fallback
    const fromArgv = await resolveHcSessionRef(
      { address: "t12", agentKind: "codex", foregroundPid: 912345, foregroundArgv: ["codex", "resume", "argv-priority-uuid"] },
      { hookStateDir, hcStateDir, home: fakeHome, env: {}, procRoot },
    );
    expect(fromArgv?.value).toBe("argv-priority-uuid");

    await writeHcSessionHook(
      { address: "t12", agent: "codex", kind: "id", value: "hook-codex-priority-uuid" },
      { hookStateDir },
    );
    const fromHook = await resolveHcSessionRef(
      { address: "t12", agentKind: "codex", foregroundPid: 912345, foregroundArgv: ["codex", "resume", "argv-priority-uuid"] },
      { hookStateDir, hcStateDir, home: fakeHome, env: {}, procRoot },
    );
    expect(fromHook?.value).toBe("hook-codex-priority-uuid");
  });
});
