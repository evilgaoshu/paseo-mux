import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildShellHookScript,
  CLAUDE_HOOK_EVENT_KEYS,
  HOOK_EVENTS_MARKER,
  HOOK_SCRIPT_NAME,
  main as runInstallTmuxHooks,
  parseClaudeSemver,
  selectClaudeHookEvents,
  upsertClaudeLikeHookConfig,
} from "../scripts/install-tmux-hooks.mjs";
import {
  deriveHookStatus,
  HOOK_EVENT_TTL_MS,
  listPendingHookPermissions,
  readValidatedHookEvents,
  type HookEventRecord,
} from "../server/backend/hook-events.js";
import {
  parseLinuxBootTimeSec,
  parseLinuxStartTimeTicks,
  parsePsLstartToMs,
  readLocalProcessStartTimeMs,
} from "../server/backend/process-start-time.js";
import { parsePsTableOutput } from "../server/backend/ps-table-cache.js";
import type { PaneProcessInfo } from "../server/backend/protocol.js";
import { buildDiagnostics, type DiagnosticsInput } from "../server/diagnostics.js";
import { computeHookToolInputHash } from "../server/harness/claude/hook-confirmation.js";
import { createTmuxClient } from "../server/tmux/client.js";
import { TMUX_FIELD_SEP, type TmuxExecFn } from "../server/tmux/exec.js";
import { TmuxHookShadowTracker } from "../server/tmux/hook-shadow.js";
import { cleanupHooksIfPluginRemoved } from "../server/uninstall-cleanup.js";
import { diagnosticsSchema } from "../shared/rpc.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "claude-hook-events-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const SESSION_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SESSION_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function runHookScript(
  scriptPath: string,
  stdinPayload: string,
  env: Record<string, string | undefined>,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = execFile(
      "/bin/sh",
      [scriptPath],
      { env: { PATH: process.env.PATH, ...env } },
      (err, stdout, stderr) => {
        const code = err && "code" in err && typeof err.code === "number" ? err.code : err ? 1 : 0;
        resolve({ stdout, stderr, code });
      },
    );
    child.stdin?.end(stdinPayload);
  });
}

async function writeEventFile(
  eventsDir: string,
  fileName: string,
  record: Record<string, unknown>,
): Promise<string> {
  await mkdir(eventsDir, { recursive: true, mode: 0o700 });
  const full = join(eventsDir, fileName);
  await writeFile(full, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  return full;
}

describe("Claude hook version gating, install, and uninstall", () => {
  it("parses Claude semver and gates lifecycle events strictly on official floors (fail-closed on unknown)", () => {
    expect(parseClaudeSemver("2.1.332 (Claude Code)")).toEqual({ major: 2, minor: 1, patch: 332, prerelease: false });
    expect(parseClaudeSemver("claude 2.1.335")).toEqual({ major: 2, minor: 1, patch: 335, prerelease: false });
    expect(parseClaudeSemver("2.1.335-rc.1 (Claude Code)")).toEqual({ major: 2, minor: 1, patch: 335, prerelease: true });
    expect(parseClaudeSemver("not-a-version")).toBeNull();
    expect(parseClaudeSemver(null)).toBeNull();

    // Unknown / unparsable version: fail-closed -> ONLY SessionStart (never risks Settings Warning menu)
    const unknownSel = selectClaudeHookEvents(null);
    expect(unknownSel.registered.map((s) => s.eventKey)).toEqual(["SessionStart"]);
    expect(unknownSel.skipped.map((s) => s.eventKey)).toHaveLength(7);

    // Below async floor (2.1.75), including 2.1.75-beta.1 prerelease: ONLY SessionStart
    expect(selectClaudeHookEvents(parseClaudeSemver("2.0.50")).registered.map((s) => s.eventKey)).toEqual([
      "SessionStart",
    ]);
    expect(selectClaudeHookEvents(parseClaudeSemver("2.1.74")).registered.map((s) => s.eventKey)).toEqual([
      "SessionStart",
    ]);
    expect(selectClaudeHookEvents(parseClaudeSemver("2.1.75-beta.1")).registered.map((s) => s.eventKey)).toEqual([
      "SessionStart",
    ]);

    // At 2.1.75: 5 async lifecycle events added, StopFailure (2.1.78) and Interrupt (2.1.335) skipped
    const at2175 = selectClaudeHookEvents(parseClaudeSemver("2.1.75"));
    expect(at2175.registered.map((s) => s.eventKey)).toEqual([
      "SessionStart",
      "UserPromptSubmit",
      "PermissionRequest",
      "PostToolUse",
      "PostToolUseFailure",
      "Stop",
    ]);
    expect(at2175.registered.slice(1).every((s) => s.async === true)).toBe(true);
    expect(at2175.skipped.map((s) => s.eventKey)).toEqual(["StopFailure", "Interrupt"]);

    // At 2.1.331 and 2.1.332-rc.1: PermissionRequest remains async (display-only) until >= 2.1.332
    const at21331 = selectClaudeHookEvents(parseClaudeSemver("2.1.331 (Claude Code)"));
    expect(at21331.registered.find((s) => s.eventKey === "PermissionRequest")).toEqual({
      eventKey: "PermissionRequest",
      async: true,
    });
    const at21332Rc = selectClaudeHookEvents(parseClaudeSemver("2.1.332-rc.1 (Claude Code)"));
    expect(at21332Rc.registered.find((s) => s.eventKey === "PermissionRequest")).toEqual({
      eventKey: "PermissionRequest",
      async: true,
    });

    // At 2.1.332 (local Claude) and 2.1.335-rc.1 (prerelease): includes StopFailure, skips Interrupt (>= 2.1.335);
    // PermissionRequest becomes synchronous with timeout: 150.
    const at21332 = selectClaudeHookEvents(parseClaudeSemver("2.1.332 (Claude Code)"));
    expect(at21332.registered.map((s) => s.eventKey)).toEqual([
      "SessionStart",
      "UserPromptSubmit",
      "PermissionRequest",
      "PostToolUse",
      "PostToolUseFailure",
      "Stop",
      "StopFailure",
    ]);
    expect(at21332.registered.find((s) => s.eventKey === "PermissionRequest")).toEqual({
      eventKey: "PermissionRequest",
      async: false,
      timeout: 150,
    });
    expect(at21332.skipped.map((s) => s.eventKey)).toEqual(["Interrupt"]);
    expect(selectClaudeHookEvents(parseClaudeSemver("2.1.335-rc.1")).skipped.map((s) => s.eventKey)).toEqual([
      "Interrupt",
    ]);

    // At 2.1.335+: all 8 events registered; SessionStart and PermissionRequest (timeout: 150) are synchronous,
    // and the other 6 lifecycle events remain async: true
    const at21335 = selectClaudeHookEvents(parseClaudeSemver("2.1.335 (Claude Code)"));
    expect(at21335.registered.map((s) => s.eventKey)).toEqual([...CLAUDE_HOOK_EVENT_KEYS]);
    expect(at21335.registered[0]?.async).toBe(false);
    expect(at21335.registered.find((s) => s.eventKey === "PermissionRequest")).toEqual({
      eventKey: "PermissionRequest",
      async: false,
      timeout: 150,
    });
    expect(
      at21335.registered
        .filter((s) => s.eventKey !== "SessionStart" && s.eventKey !== "PermissionRequest")
        .every((s) => s.async === true),
    ).toBe(true);
    expect(at21335.skipped).toEqual([]);
  });

  it("registers version-gated async hooks while preserving user hooks, upgrades sync->async, and cleans ALL 8 events on both CLI and server uninstall", async () => {
    const fakeHome = join(dir, "home");
    const claudeDir = join(fakeHome, ".claude");
    const paseoHome = join(fakeHome, ".paseo");
    await mkdir(claudeDir, { recursive: true });
    await mkdir(paseoHome, { recursive: true });

    const settingsPath = join(claudeDir, "settings.json");
    const hookFile = join(claudeDir, "hooks", HOOK_SCRIPT_NAME);
    const originalSettings = {
      theme: "dark",
      hooks: {
        SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "/usr/local/bin/user-start.sh" }] }],
        Stop: [{ hooks: [{ type: "command", command: "/usr/local/bin/user-stop.sh" }] }],
        Interrupt: [{ hooks: [{ type: "command", command: "/usr/local/bin/user-interrupt.sh" }] }],
      },
    };
    await writeFile(settingsPath, `${JSON.stringify(originalSettings, null, 2)}\n`, { mode: 0o600 });
    await chmod(settingsPath, 0o600);

    // 1. Install with Claude 2.1.335 (all 8 events)
    expect(runInstallTmuxHooks(["--optional"], {}, fakeHome, { claudeVersion: "2.1.335" })).toBe(0);
    const afterInstall = JSON.parse(await readFile(settingsPath, "utf8")) as {
      hooks: Record<
        string,
        Array<{ matcher?: string; hooks: Array<{ type: string; command: string; async?: boolean; timeout?: number }> }>
      >;
    };
    for (const key of CLAUDE_HOOK_EVENT_KEYS) {
      const entries = afterInstall.hooks[key] ?? [];
      const ours = entries.flatMap((e) => e.hooks).filter((h) => h.command === hookFile);
      expect(ours, `expected managed hook on ${key}`).toHaveLength(1);
      if (key === "SessionStart") {
        expect(ours[0]?.async).toBeUndefined();
        expect(ours[0]?.timeout).toBeUndefined();
      } else if (key === "PermissionRequest") {
        expect(ours[0]?.async).toBeUndefined();
        expect(ours[0]?.timeout).toBe(150);
      } else {
        expect(ours[0]?.async).toBe(true);
        expect(ours[0]?.timeout).toBeUndefined();
      }
    }
    // Pre-existing user hooks preserved
    expect(afterInstall.hooks.Stop?.some((e) => e.hooks.some((h) => h.command === "/usr/local/bin/user-stop.sh"))).toBe(true);
    expect(afterInstall.hooks.Interrupt?.some((e) => e.hooks.some((h) => h.command === "/usr/local/bin/user-interrupt.sh"))).toBe(true);

    // Re-running is idempotent
    expect(
      upsertClaudeLikeHookConfig(settingsPath, hookFile, selectClaudeHookEvents(parseClaudeSemver("2.1.335")).registered, false),
    ).toBe("unchanged");

    // Simulate a legacy non-async managed entry on PostToolUse and verify upsert upgrades it to async: true
    afterInstall.hooks.PostToolUse = [{ hooks: [{ type: "command", command: hookFile }] }];
    await writeFile(settingsPath, `${JSON.stringify(afterInstall, null, 2)}\n`, { mode: 0o600 });
    expect(
      upsertClaudeLikeHookConfig(settingsPath, hookFile, [{ eventKey: "PostToolUse", async: true }], false),
    ).toBe("updated");
    const afterAsyncUpgrade = JSON.parse(await readFile(settingsPath, "utf8")) as typeof afterInstall;
    expect(afterAsyncUpgrade.hooks.PostToolUse?.[0]?.hooks[0]).toEqual({
      type: "command",
      command: hookFile,
      async: true,
    });

    // Seed event files in all 3 backend event dirs + orphan temp file
    const stateBase = join(fakeHome, ".local", "state", "paseo-mux");
    await writeEventFile(join(stateBase, "tmux-events"), "pane-1-1700000000000-ev-42-01234567.json", { v: 1 });
    await writeEventFile(join(stateBase, "tmux-events"), ".ev-orphan.tmp", { v: 1 });
    await writeEventFile(join(stateBase, "hc-events"), "addr-t1-1700000000000-perm-42-abcdef01.json", { v: 1 });
    await writeEventFile(join(stateBase, "rex-events"), "block-b1-1700000000000-ev-42-deadbeef.json", { v: 1 });

    // 2. CLI uninstall removes ALL 8 Claude events & all 3 event dirs, preserving exact originalSettings
    expect(runInstallTmuxHooks(["--uninstall"], {}, fakeHome)).toBe(0);
    expect(JSON.parse(await readFile(settingsPath, "utf8"))).toEqual(originalSettings);
    expect((await stat(settingsPath)).mode & 0o777).toBe(0o600);
    expect(existsSync(join(stateBase, "tmux-events"))).toBe(false);
    expect(existsSync(join(stateBase, "hc-events"))).toBe(false);
    expect(existsSync(join(stateBase, "rex-events"))).toBe(false);

    // 3. Re-install at 2.1.335 and verify server-side `cleanupHooksIfPluginRemoved` cleans ALL 8 events & event dirs too
    expect(runInstallTmuxHooks(["--optional"], {}, fakeHome, { claudeVersion: "2.1.335" })).toBe(0);
    const customEvDir = join(dir, "custom-tmux-events");
    await writeEventFile(join(stateBase, "tmux-events"), "pane-2-1700000000000-ev-42-01234567.json", { v: 1 });
    await writeEventFile(customEvDir, "pane-9-1700000000000-perm-42-11223344.json", { v: 1 });
    await writeFile(join(customEvDir, "unrelated.txt"), "keep\n");
    await writeFile(join(paseoHome, "config.json"), JSON.stringify({ version: 1, plugins: {} }));

    const env = { HOME: fakeHome, PASEO_HOME: paseoHome, PASEO_MUX_TMUX_EVENTS_DIR: customEvDir };
    const cleaned = cleanupHooksIfPluginRemoved({ paseoHome, env, home: fakeHome });
    expect(cleaned.cleaned).toBe(true);
    expect(JSON.parse(await readFile(settingsPath, "utf8"))).toEqual(originalSettings);
    expect(existsSync(join(stateBase, "tmux-events"))).toBe(false);
    expect(existsSync(join(customEvDir, "pane-9-1700000000000-perm-42-11223344.json"))).toBe(false);
    expect(await readFile(join(customEvDir, "unrelated.txt"), "utf8")).toBe("keep\n");
  });
});

describe("Claude hook script execution: data minimization, multi-backend writes, pruning, and safety", () => {
  it("outputs nothing on stdout, exits 0 on errors, writes 0700/0600 immutable records for tmux/hc/rex, strips sensitive data, marks oversized tool_input truncated, preserves subagent PermissionRequest, and prunes handled permissions", async () => {
    const scriptPath = join(dir, HOOK_SCRIPT_NAME);
    const script = buildShellHookScript({ agent: "claude", idFields: ["session_id"], pathFields: ["transcript_path"] });
    expect(script).toContain(HOOK_EVENTS_MARKER);
    await writeFile(scriptPath, script, { mode: 0o755 });

    const tmuxEvents = join(dir, "tmux-events");
    const hcEvents = join(dir, "hc-events");
    const rexEvents = join(dir, "rex-events");
    const env = {
      HOME: dir,
      TMUX_PANE: "%7",
      HC_TERMINAL_ID: "t6",
      REX_BLOCK: "block:blk-1",
      PASEO_MUX_TMUX_EVENTS_DIR: tmuxEvents,
      PASEO_MUX_HC_EVENTS_DIR: hcEvents,
      PASEO_MUX_REX_EVENTS_DIR: rexEvents,
    };

    // Malformed stdin: zero stdout, exit 0, no files written
    const badRes = await runHookScript(scriptPath, "{not-json", env);
    expect(badRes.code).toBe(0);
    expect(badRes.stdout).toBe("");
    expect(existsSync(tmuxEvents)).toBe(false);

    // 1. UserPromptSubmit: must NEVER store prompt text; zero stdout
    const promptRes = await runHookScript(
      scriptPath,
      JSON.stringify({
        hook_event_name: "UserPromptSubmit",
        session_id: SESSION_A,
        prompt: "TOP_SECRET_USER_PROMPT_DO_NOT_STORE",
      }),
      env,
    );
    expect(promptRes.code).toBe(0);
    expect(promptRes.stdout).toBe("");

    // Verify directory mode 0700 and file mode 0600 across all 3 backends
    expect((await stat(tmuxEvents)).mode & 0o777).toBe(0o700);
    expect((await stat(hcEvents)).mode & 0o777).toBe(0o700);
    expect((await stat(rexEvents)).mode & 0o777).toBe(0o700);
    const tmuxFiles1 = await readdir(tmuxEvents);
    expect(tmuxFiles1).toHaveLength(1);
    expect((await stat(join(tmuxEvents, tmuxFiles1[0]!))).mode & 0o777).toBe(0o600);
    expect(await readdir(hcEvents)).toHaveLength(1);
    expect(await readdir(rexEvents)).toHaveLength(1);

    const promptRaw = await readFile(join(tmuxEvents, tmuxFiles1[0]!), "utf8");
    expect(promptRaw).not.toContain("TOP_SECRET_USER_PROMPT_DO_NOT_STORE");
    const promptRec = JSON.parse(promptRaw) as Record<string, unknown>;
    expect(promptRec).toMatchObject({
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "UserPromptSubmit",
      sessionId: SESSION_A,
    });
    expect(promptRec.prompt).toBeUndefined();
    expect(Array.isArray(promptRec.ancestors)).toBe(true);
    expect((promptRec.ancestors as number[]).includes(process.pid)).toBe(true);

    // 2. PermissionRequest with subagent agent_id MUST NOT be ignored, and stores toolInput when within cap
    const permRes = await runHookScript(
      scriptPath,
      JSON.stringify({
        hook_event_name: "PermissionRequest",
        session_id: SESSION_A,
        agent_id: "subagent-42",
        tool_name: "Bash",
        tool_input: { command: "git status" },
      }),
      env,
    );
    expect(permRes.code).toBe(0);
    expect(permRes.stdout).toBe("");
    const permFile = (await readdir(tmuxEvents)).find((n) => n.includes("-perm-"));
    expect(permFile).toBeDefined();
    const permRec = JSON.parse(await readFile(join(tmuxEvents, permFile!), "utf8")) as Record<string, unknown>;
    expect(permRec).toMatchObject({
      event: "PermissionRequest",
      agentId: "subagent-42",
      toolName: "Bash",
      toolInput: { command: "git status" },
      toolInputHash: computeHookToolInputHash(SESSION_A, "Bash", { command: "git status" }),
    });
    expect(permRec.toolInputTruncated).toBeUndefined();

    // 3. Oversized PermissionRequest tool_input (> 8192 bytes) MUST be marked truncated, omit raw toolInput, and still record toolInputHash
    const bigCommand = "x".repeat(9000);
    const bigRes = await runHookScript(
      scriptPath,
      JSON.stringify({
        hook_event_name: "PermissionRequest",
        session_id: SESSION_A,
        tool_name: "Bash",
        tool_input: { command: bigCommand },
      }),
      env,
    );
    expect(bigRes.code).toBe(0);
    expect(bigRes.stdout).toBe("");
    const permFiles = (await readdir(tmuxEvents)).filter((n) => n.includes("-perm-"));
    expect(permFiles).toHaveLength(2);
    const bigPermFile = permFiles.find((n) => n !== permFile)!;
    const bigPermRec = JSON.parse(await readFile(join(tmuxEvents, bigPermFile), "utf8")) as Record<string, unknown>;
    expect(bigPermRec.toolInput).toBeUndefined();
    expect(bigPermRec.toolInputTruncated).toBe(true);
    expect(typeof bigPermRec.toolInputBytes).toBe("number");
    expect(bigPermRec.toolInputBytes as number).toBeGreaterThan(8192);
    expect(bigPermRec.toolInputHash).toBe(computeHookToolInputHash(SESSION_A, "Bash", { command: bigCommand }));

    // 4. PostToolUse for subagent-42 strips tool_input & tool_response, preserves mismatched perm, and prunes matching perm
    const postSubMismatchRes = await runHookScript(
      scriptPath,
      JSON.stringify({
        hook_event_name: "PostToolUse",
        session_id: SESSION_A,
        agent_id: "subagent-42",
        tool_name: "Bash",
        tool_use_id: "toolu_sub_other",
        tool_input: { command: "SECRET_TOOL_INPUT" },
        tool_response: { stdout: "SECRET_TOOL_OUTPUT" },
      }),
      env,
    );
    expect(postSubMismatchRes.code).toBe(0);
    expect(postSubMismatchRes.stdout).toBe("");
    expect(existsSync(join(tmuxEvents, permFile!))).toBe(true); // different toolInputHash must NOT prune permFile!
    expect(existsSync(join(tmuxEvents, bigPermFile))).toBe(true);

    const postSubRes = await runHookScript(
      scriptPath,
      JSON.stringify({
        hook_event_name: "PostToolUse",
        session_id: SESSION_A,
        agent_id: "subagent-42",
        tool_name: "Bash",
        tool_use_id: "toolu_sub1",
        tool_input: { command: "git status" },
        tool_response: { stdout: "SECRET_TOOL_OUTPUT" },
      }),
      env,
    );
    expect(postSubRes.code).toBe(0);
    expect(postSubRes.stdout).toBe("");
    expect(existsSync(join(tmuxEvents, permFile!))).toBe(false); // matching toolInputHash pruned subagent-42 perm!
    expect(existsSync(join(tmuxEvents, bigPermFile))).toBe(true); // main-agent perm still pending!
    for (const f of (await readdir(tmuxEvents)).filter((n) => !n.includes("-perm-") && n !== tmuxFiles1[0])) {
      const postSubRaw = await readFile(join(tmuxEvents, f), "utf8");
      expect(postSubRaw).not.toContain("SECRET_TOOL_INPUT");
      expect(postSubRaw).not.toContain("SECRET_TOOL_OUTPUT");
    }

    // 5. PostToolUseFailure strips tool_input & error, preserves mismatched truncated perm, and prunes on matching hash; Stop strips last_assistant_message
    const failMismatchRes = await runHookScript(
      scriptPath,
      JSON.stringify({
        hook_event_name: "PostToolUseFailure",
        session_id: SESSION_A,
        tool_name: "Bash",
        tool_use_id: "toolu_fail_other",
        tool_input: { command: "SECRET_FAIL_CMD" },
        error: "SECRET_ERROR_BODY",
      }),
      env,
    );
    expect(failMismatchRes.code).toBe(0);
    expect(failMismatchRes.stdout).toBe("");
    expect(existsSync(join(tmuxEvents, bigPermFile))).toBe(true); // mismatched hash preserves truncated perm!

    const failRes = await runHookScript(
      scriptPath,
      JSON.stringify({
        hook_event_name: "PostToolUseFailure",
        session_id: SESSION_A,
        tool_name: "Bash",
        tool_use_id: "toolu_fail1",
        tool_input: { command: bigCommand },
        error: "SECRET_ERROR_BODY",
      }),
      env,
    );
    expect(failRes.code).toBe(0);
    expect(failRes.stdout).toBe("");
    expect(existsSync(join(tmuxEvents, bigPermFile))).toBe(false); // matching hash pruned truncated main perm!

    const stopRes = await runHookScript(
      scriptPath,
      JSON.stringify({
        hook_event_name: "Stop",
        session_id: SESSION_A,
        last_assistant_message: "SECRET_ASSISTANT_REPLY",
      }),
      env,
    );
    expect(stopRes.code).toBe(0);
    expect(stopRes.stdout).toBe("");
    for (const f of await readdir(tmuxEvents)) {
      const content = await readFile(join(tmuxEvents, f), "utf8");
      expect(content).not.toContain("SECRET_FAIL_CMD");
      expect(content).not.toContain("SECRET_ERROR_BODY");
      expect(content).not.toContain("SECRET_ASSISTANT_REPLY");
    }

    // 6. SessionStart with agent_id is still ignored (never writes session file)
    const stateDir = join(dir, "tmux-sessions");
    const subSessionRes = await runHookScript(
      scriptPath,
      JSON.stringify({ hook_event_name: "SessionStart", session_id: SESSION_A, agent_id: "subagent-1" }),
      { ...env, PASEO_MUX_TMUX_STATE_DIR: stateDir },
    );
    expect(subSessionRes.code).toBe(0);
    expect(existsSync(join(stateDir, "pane-7.json"))).toBe(false);
  });

  it("preserves pending Bash PermissionRequest across unrelated PostToolUse(Read) and PostToolUseFailure(Read), then prunes it on PostToolUse(Bash)", async () => {
    const scriptPath = join(dir, HOOK_SCRIPT_NAME);
    await writeFile(
      scriptPath,
      buildShellHookScript({ agent: "claude", idFields: ["session_id"], pathFields: ["transcript_path"] }),
      { mode: 0o755 },
    );

    const tmuxEvents = join(dir, "tmux-events");
    const hcEvents = join(dir, "hc-events");
    const rexEvents = join(dir, "rex-events");
    const env = {
      HOME: dir,
      TMUX_PANE: "%7",
      HC_TERMINAL_ID: "t6",
      REX_BLOCK: "block:blk-1",
      PASEO_MUX_TMUX_EVENTS_DIR: tmuxEvents,
      PASEO_MUX_HC_EVENTS_DIR: hcEvents,
      PASEO_MUX_REX_EVENTS_DIR: rexEvents,
    };

    const permRes = await runHookScript(
      scriptPath,
      JSON.stringify({
        hook_event_name: "PermissionRequest",
        session_id: SESSION_A,
        tool_name: "Bash",
        tool_input: { command: "rm -rf build" },
      }),
      env,
    );
    expect(permRes.code).toBe(0);

    const tmuxPerm = (await readdir(tmuxEvents)).find((n) => n.includes("-perm-"))!;
    const hcPerm = (await readdir(hcEvents)).find((n) => n.includes("-perm-"))!;
    const rexPerm = (await readdir(rexEvents)).find((n) => n.includes("-perm-"))!;
    expect(tmuxPerm).toBeDefined();
    expect(hcPerm).toBeDefined();
    expect(rexPerm).toBeDefined();

    // Unrelated auto-approved PostToolUse(Read) must NOT delete the pending Bash perm in any backend.
    const postReadRes = await runHookScript(
      scriptPath,
      JSON.stringify({
        hook_event_name: "PostToolUse",
        session_id: SESSION_A,
        tool_name: "Read",
        tool_use_id: "toolu_read_1",
      }),
      env,
    );
    expect(postReadRes.code).toBe(0);
    expect(existsSync(join(tmuxEvents, tmuxPerm))).toBe(true);
    expect(existsSync(join(hcEvents, hcPerm))).toBe(true);
    expect(existsSync(join(rexEvents, rexPerm))).toBe(true);

    // Unrelated PostToolUseFailure(Read) must also NOT delete the pending Bash perm.
    const failReadRes = await runHookScript(
      scriptPath,
      JSON.stringify({
        hook_event_name: "PostToolUseFailure",
        session_id: SESSION_A,
        tool_name: "Read",
        tool_use_id: "toolu_read_2",
      }),
      env,
    );
    expect(failReadRes.code).toBe(0);
    expect(existsSync(join(tmuxEvents, tmuxPerm))).toBe(true);
    expect(existsSync(join(hcEvents, hcPerm))).toBe(true);
    expect(existsSync(join(rexEvents, rexPerm))).toBe(true);

    // Matching PostToolUse(Bash) DOES delete the pending Bash perm across all 3 backends.
    const postBashRes = await runHookScript(
      scriptPath,
      JSON.stringify({
        hook_event_name: "PostToolUse",
        session_id: SESSION_A,
        tool_name: "Bash",
        tool_use_id: "toolu_bash_1",
      }),
      env,
    );
    expect(postBashRes.code).toBe(0);
    expect(existsSync(join(tmuxEvents, tmuxPerm))).toBe(false);
    expect(existsSync(join(hcEvents, hcPerm))).toBe(false);
    expect(existsSync(join(rexEvents, rexPerm))).toBe(false);
  });

  it("prunes only the earliest matching same-scope PermissionRequest on PostToolUse / PostToolUseFailure and handles missing toolName", async () => {
    const scriptPath = join(dir, HOOK_SCRIPT_NAME);
    await writeFile(
      scriptPath,
      buildShellHookScript({ agent: "claude", idFields: ["session_id"], pathFields: ["transcript_path"] }),
      { mode: 0o755 },
    );

    const tmuxEvents = join(dir, "tmux-events");
    const env = {
      HOME: dir,
      TMUX_PANE: "%7",
      PASEO_MUX_TMUX_EVENTS_DIR: tmuxEvents,
    };

    // Two concurrent same-scope PermissionRequest(Bash) records
    expect(
      (
        await runHookScript(
          scriptPath,
          JSON.stringify({
            hook_event_name: "PermissionRequest",
            session_id: SESSION_A,
            tool_name: "Bash",
            tool_input: { command: "echo first" },
          }),
          env,
        )
      ).code,
    ).toBe(0);
    const firstPerm = (await readdir(tmuxEvents)).find((n) => n.includes("-perm-"))!;
    expect(firstPerm).toBeDefined();

    expect(
      (
        await runHookScript(
          scriptPath,
          JSON.stringify({
            hook_event_name: "PermissionRequest",
            session_id: SESSION_A,
            tool_name: "Bash",
            tool_input: { command: "echo second" },
          }),
          env,
        )
      ).code,
    ).toBe(0);
    const twoPerms = (await readdir(tmuxEvents)).filter((n) => n.includes("-perm-"));
    expect(twoPerms).toHaveLength(2);
    const secondPerm = twoPerms.find((n) => n !== firstPerm)!;

    // One PostToolUse(Bash) must prune ONLY the earliest perm (firstPerm), keeping secondPerm on disk.
    expect(
      (
        await runHookScript(
          scriptPath,
          JSON.stringify({
            hook_event_name: "PostToolUse",
            session_id: SESSION_A,
            tool_name: "Bash",
            tool_use_id: "toolu_bash_first",
          }),
          env,
        )
      ).code,
    ).toBe(0);
    expect(existsSync(join(tmuxEvents, firstPerm))).toBe(false);
    expect(existsSync(join(tmuxEvents, secondPerm))).toBe(true);

    // Next PostToolUseFailure(Bash) prunes secondPerm.
    expect(
      (
        await runHookScript(
          scriptPath,
          JSON.stringify({
            hook_event_name: "PostToolUseFailure",
            session_id: SESSION_A,
            tool_name: "Bash",
            tool_use_id: "toolu_bash_second",
          }),
          env,
        )
      ).code,
    ).toBe(0);
    expect(existsSync(join(tmuxEvents, secondPerm))).toBe(false);

    // Missing toolName on PermissionRequest matches any PostToolUse in the same scope;
    // missing toolName on PostToolUse prunes the earliest perm in the same scope.
    expect(
      (
        await runHookScript(
          scriptPath,
          JSON.stringify({
            hook_event_name: "PermissionRequest",
            session_id: SESSION_A,
            tool_input: { command: "echo untyped" },
          }),
          env,
        )
      ).code,
    ).toBe(0);
    const untypedPerm = (await readdir(tmuxEvents)).find((n) => n.includes("-perm-"))!;
    expect(
      (
        await runHookScript(
          scriptPath,
          JSON.stringify({
            hook_event_name: "PostToolUse",
            session_id: SESSION_A,
            tool_name: "Bash",
          }),
          env,
        )
      ).code,
    ).toBe(0);
    expect(existsSync(join(tmuxEvents, untypedPerm))).toBe(false);

    expect(
      (
        await runHookScript(
          scriptPath,
          JSON.stringify({
            hook_event_name: "PermissionRequest",
            session_id: SESSION_A,
            tool_name: "Bash",
            tool_input: { command: "echo third" },
          }),
          env,
        )
      ).code,
    ).toBe(0);
    const thirdPerm = (await readdir(tmuxEvents)).find((n) => n.includes("-perm-"))!;
    expect(
      (
        await runHookScript(
          scriptPath,
          JSON.stringify({
            hook_event_name: "PostToolUse",
            session_id: SESSION_A,
          }),
          env,
        )
      ).code,
    ).toBe(0);
    expect(existsSync(join(tmuxEvents, thirdPerm))).toBe(false);
  });

  it("isolates PermissionRequest pruning across agentId scopes, clears all perms in a subagent scope on subagent Stop/StopFailure/Interrupt, and clears all scopes on main Stop", async () => {
    const scriptPath = join(dir, HOOK_SCRIPT_NAME);
    await writeFile(
      scriptPath,
      buildShellHookScript({ agent: "claude", idFields: ["session_id"], pathFields: ["transcript_path"] }),
      { mode: 0o755 },
    );

    const tmuxEvents = join(dir, "tmux-events");
    const env = {
      HOME: dir,
      TMUX_PANE: "%7",
      PASEO_MUX_TMUX_EVENTS_DIR: tmuxEvents,
    };

    const addPerm = async (payload: Record<string, unknown>): Promise<string> => {
      const before = new Set((existsSync(tmuxEvents) ? await readdir(tmuxEvents) : []).filter((n) => n.includes("-perm-")));
      const res = await runHookScript(
        scriptPath,
        JSON.stringify({ hook_event_name: "PermissionRequest", session_id: SESSION_A, ...payload }),
        env,
      );
      expect(res.code).toBe(0);
      const after = (await readdir(tmuxEvents)).filter((n) => n.includes("-perm-"));
      const created = after.find((n) => !before.has(n));
      expect(created).toBeDefined();
      return created!;
    };

    const mainBash = await addPerm({ tool_name: "Bash", tool_input: { command: "main-cmd" } });
    const sub1Bash = await addPerm({ agent_id: "sub-1", tool_name: "Bash", tool_input: { command: "sub1-cmd-1" } });
    const sub1Edit = await addPerm({ agent_id: "sub-1", tool_name: "Edit", tool_input: { file_path: "a.ts" } });
    const sub2Bash1 = await addPerm({ agent_id: "sub-2", tool_name: "Bash", tool_input: { command: "sub2-cmd-1" } });
    const sub2Bash2 = await addPerm({ agent_id: "sub-2", tool_name: "Write", tool_input: { file_path: "b.ts" } });
    const sub3Bash1 = await addPerm({ agent_id: "sub-3", tool_name: "Bash", tool_input: { command: "sub3-cmd-1" } });
    const sub3Bash2 = await addPerm({ agent_id: "sub-3", tool_name: "Edit", tool_input: { file_path: "c.ts" } });

    // Cross-scope PostToolUse(Bash) in sub-1 must only prune sub1Bash (not mainBash, sub1Edit, sub2, or sub3).
    expect(
      (
        await runHookScript(
          scriptPath,
          JSON.stringify({ hook_event_name: "PostToolUse", session_id: SESSION_A, agent_id: "sub-1", tool_name: "Bash" }),
          env,
        )
      ).code,
    ).toBe(0);
    expect(existsSync(join(tmuxEvents, sub1Bash))).toBe(false);
    expect(existsSync(join(tmuxEvents, sub1Edit))).toBe(true);
    expect(existsSync(join(tmuxEvents, mainBash))).toBe(true);
    expect(existsSync(join(tmuxEvents, sub2Bash1))).toBe(true);
    expect(existsSync(join(tmuxEvents, sub3Bash1))).toBe(true);

    // Add a second perm to sub-1, then subagent Stop must clear ALL perms in sub-1 only.
    const sub1Extra = await addPerm({ agent_id: "sub-1", tool_name: "Bash", tool_input: { command: "sub1-cmd-2" } });
    expect(
      (
        await runHookScript(
          scriptPath,
          JSON.stringify({ hook_event_name: "Stop", session_id: SESSION_A, agent_id: "sub-1" }),
          env,
        )
      ).code,
    ).toBe(0);
    expect(existsSync(join(tmuxEvents, sub1Edit))).toBe(false);
    expect(existsSync(join(tmuxEvents, sub1Extra))).toBe(false);
    expect(existsSync(join(tmuxEvents, mainBash))).toBe(true);
    expect(existsSync(join(tmuxEvents, sub2Bash1))).toBe(true);
    expect(existsSync(join(tmuxEvents, sub2Bash2))).toBe(true);
    expect(existsSync(join(tmuxEvents, sub3Bash1))).toBe(true);
    expect(existsSync(join(tmuxEvents, sub3Bash2))).toBe(true);

    // Subagent StopFailure clears ALL perms in sub-2 only.
    expect(
      (
        await runHookScript(
          scriptPath,
          JSON.stringify({ hook_event_name: "StopFailure", session_id: SESSION_A, agent_id: "sub-2" }),
          env,
        )
      ).code,
    ).toBe(0);
    expect(existsSync(join(tmuxEvents, sub2Bash1))).toBe(false);
    expect(existsSync(join(tmuxEvents, sub2Bash2))).toBe(false);
    expect(existsSync(join(tmuxEvents, mainBash))).toBe(true);
    expect(existsSync(join(tmuxEvents, sub3Bash1))).toBe(true);
    expect(existsSync(join(tmuxEvents, sub3Bash2))).toBe(true);

    // Subagent Interrupt clears ALL perms in sub-3 only.
    expect(
      (
        await runHookScript(
          scriptPath,
          JSON.stringify({ hook_event_name: "Interrupt", session_id: SESSION_A, agent_id: "sub-3" }),
          env,
        )
      ).code,
    ).toBe(0);
    expect(existsSync(join(tmuxEvents, sub3Bash1))).toBe(false);
    expect(existsSync(join(tmuxEvents, sub3Bash2))).toBe(false);
    expect(existsSync(join(tmuxEvents, mainBash))).toBe(true);

    // Main-turn Stop clears BOTH main and any remaining subagent perms.
    const sub4Perm = await addPerm({ agent_id: "sub-4", tool_name: "Bash", tool_input: { command: "sub4-cmd" } });
    expect(
      (
        await runHookScript(
          scriptPath,
          JSON.stringify({ hook_event_name: "Stop", session_id: SESSION_A }),
          env,
        )
      ).code,
    ).toBe(0);
    expect(existsSync(join(tmuxEvents, mainBash))).toBe(false);
    expect(existsSync(join(tmuxEvents, sub4Perm))).toBe(false);
  });

  it("does not delete corrupt or unparsable perm JSON files on PostToolUse while still pruning valid matching perms", async () => {
    const scriptPath = join(dir, HOOK_SCRIPT_NAME);
    await writeFile(
      scriptPath,
      buildShellHookScript({ agent: "claude", idFields: ["session_id"], pathFields: ["transcript_path"] }),
      { mode: 0o755 },
    );

    const tmuxEvents = join(dir, "tmux-events");
    await mkdir(tmuxEvents, { recursive: true, mode: 0o700 });
    const env = {
      HOME: dir,
      TMUX_PANE: "%7",
      PASEO_MUX_TMUX_EVENTS_DIR: tmuxEvents,
    };

    const earlierTs = Date.now() - 5_000;
    const corruptPermPath = join(tmuxEvents, `pane-7-${earlierTs}-perm-101-deadbeef.json`);
    const nonDictPermPath = join(tmuxEvents, `pane-7-${earlierTs + 1}-perm-102-cafebabe.json`);
    await writeFile(corruptPermPath, "{corrupt json\n", { mode: 0o600 });
    await writeFile(nonDictPermPath, '["not-an-object"]\n', { mode: 0o600 });

    // Valid Bash perm created after the corrupt ones
    expect(
      (
        await runHookScript(
          scriptPath,
          JSON.stringify({
            hook_event_name: "PermissionRequest",
            session_id: SESSION_A,
            tool_name: "Bash",
            tool_input: { command: "echo ok" },
          }),
          env,
        )
      ).code,
    ).toBe(0);
    const validPermName = (await readdir(tmuxEvents)).find(
      (n) => n.includes("-perm-") && !n.includes("deadbeef") && !n.includes("cafebabe"),
    )!;
    expect(validPermName).toBeDefined();

    // PostToolUse(Read): keeps corrupt files AND valid Bash perm
    expect(
      (
        await runHookScript(
          scriptPath,
          JSON.stringify({ hook_event_name: "PostToolUse", session_id: SESSION_A, tool_name: "Read" }),
          env,
        )
      ).code,
    ).toBe(0);
    expect(existsSync(corruptPermPath)).toBe(true);
    expect(existsSync(nonDictPermPath)).toBe(true);
    expect(existsSync(join(tmuxEvents, validPermName))).toBe(true);

    // PostToolUse(Bash): deletes ONLY valid Bash perm; corrupt & non-dict perm files remain untouched (unknown)
    expect(
      (
        await runHookScript(
          scriptPath,
          JSON.stringify({ hook_event_name: "PostToolUse", session_id: SESSION_A, tool_name: "Bash" }),
          env,
        )
      ).code,
    ).toBe(0);
    expect(existsSync(corruptPermPath)).toBe(true);
    expect(existsSync(nonDictPermPath)).toBe(true);
    expect(existsSync(join(tmuxEvents, validPermName))).toBe(false);
  });

  it("integrates generated hook script files with readValidatedHookEvents and listPendingHookPermissions", async () => {
    const scriptPath = join(dir, HOOK_SCRIPT_NAME);
    await writeFile(
      scriptPath,
      buildShellHookScript({ agent: "claude", idFields: ["session_id"], pathFields: ["transcript_path"] }),
      { mode: 0o755 },
    );

    const tmuxEvents = join(dir, "tmux-events");
    const env = {
      HOME: dir,
      TMUX_PANE: "%7",
      PASEO_MUX_TMUX_EVENTS_DIR: tmuxEvents,
    };
    const procStartMs = Date.now() - 10_000;
    const readPending = async () => {
      const events = await readValidatedHookEvents({
        eventsDir: tmuxEvents,
        filePrefix: "pane-7",
        idField: "paneId",
        expectedId: "%7",
        expectedAgent: "claude",
        expectedSessionId: SESSION_A,
        livePids: new Set([process.pid]),
        isLocal: true,
        readProcessStartTimeMs: async () => procStartMs,
      });
      return listPendingHookPermissions(events);
    };

    // 1. Two same-scope PermissionRequest(Bash) written by the real hook script -> server sees pending.length === 2
    expect(
      (
        await runHookScript(
          scriptPath,
          JSON.stringify({
            hook_event_name: "PermissionRequest",
            session_id: SESSION_A,
            tool_name: "Bash",
            tool_input: { command: "cmd-first" },
          }),
          env,
        )
      ).code,
    ).toBe(0);
    expect(
      (
        await runHookScript(
          scriptPath,
          JSON.stringify({
            hook_event_name: "PermissionRequest",
            session_id: SESSION_A,
            tool_name: "Bash",
            tool_input: { command: "cmd-second" },
          }),
          env,
        )
      ).code,
    ).toBe(0);

    const pendingBefore = await readPending();
    expect(pendingBefore).toHaveLength(2);
    expect(pendingBefore.map((p) => (p.toolInput as { command?: string })?.command)).toEqual([
      "cmd-first",
      "cmd-second",
    ]);

    // 2. Unrelated PostToolUse(Read) -> both Bash perms preserved on disk and seen by server
    expect(
      (
        await runHookScript(
          scriptPath,
          JSON.stringify({
            hook_event_name: "PostToolUse",
            session_id: SESSION_A,
            tool_name: "Read",
            tool_use_id: "toolu_read_1",
          }),
          env,
        )
      ).code,
    ).toBe(0);

    const pendingAfterRead = await readPending();
    expect(pendingAfterRead).toHaveLength(2);
    expect(pendingAfterRead.map((p) => (p.toolInput as { command?: string })?.command)).toEqual([
      "cmd-first",
      "cmd-second",
    ]);

    // 3. One PostToolUse(Bash) -> only earliest Bash perm pruned; server sees pending.length === 1 ("cmd-second")
    expect(
      (
        await runHookScript(
          scriptPath,
          JSON.stringify({
            hook_event_name: "PostToolUse",
            session_id: SESSION_A,
            tool_name: "Bash",
            tool_use_id: "toolu_bash_1",
          }),
          env,
        )
      ).code,
    ).toBe(0);

    const pendingAfterOneBash = await readPending();
    expect(pendingAfterOneBash).toHaveLength(1);
    expect(pendingAfterOneBash[0]?.toolInput).toEqual({ command: "cmd-second" });

    // Re-reading a second time (modeling #3c live re-verification on Allow) must remain idempotent
    const pendingAfterOneBashAgain = await readPending();
    expect(pendingAfterOneBashAgain).toHaveLength(1);
    expect(pendingAfterOneBashAgain[0]?.toolInput).toEqual({ command: "cmd-second" });

    // 4. Another PostToolUse(Read) still preserves the remaining Bash perm ("cmd-second")
    expect(
      (
        await runHookScript(
          scriptPath,
          JSON.stringify({
            hook_event_name: "PostToolUse",
            session_id: SESSION_A,
            tool_name: "Read",
            tool_use_id: "toolu_read_2",
          }),
          env,
        )
      ).code,
    ).toBe(0);

    const pendingAfterSecondRead = await readPending();
    expect(pendingAfterSecondRead).toHaveLength(1);
    expect(pendingAfterSecondRead[0]?.toolInput).toEqual({ command: "cmd-second" });

    // 5. Final PostToolUse(Bash) clears the remaining perm -> pending.length === 0
    expect(
      (
        await runHookScript(
          scriptPath,
          JSON.stringify({
            hook_event_name: "PostToolUse",
            session_id: SESSION_A,
            tool_name: "Bash",
            tool_use_id: "toolu_bash_2",
          }),
          env,
        )
      ).code,
    ).toBe(0);

    expect(await readPending()).toEqual([]);
  });
});

describe("process start time parsing and strict event validation", () => {
  it("parses macOS lstart and Linux /proc boot+start times and fails closed on invalid input", async () => {
    const ms = parsePsLstartToMs("Thu Oct  3 22:13:44 2026");
    expect(ms).toBe(new Date(2026, 9, 3, 22, 13, 44, 0).getTime());
    expect(parsePsLstartToMs("Thu Feb 30 12:00:00 2026")).toBeNull();
    expect(parsePsLstartToMs("?")).toBeNull();
    expect(parsePsLstartToMs("")).toBeNull();

    expect(parseLinuxBootTimeSec("cpu 1 2 3\nbtime 1700000000\nprocesses 42\n")).toBe(1700000000);
    expect(parseLinuxBootTimeSec("cpu 1 2 3\n")).toBeNull();
    const sampleStat = "3000 (claude) S 100 3000 100 34816 3000 4194304 1 0 0 0 1 1 0 0 20 0 1 0 12345 100 10";
    expect(parseLinuxStartTimeTicks(sampleStat)).toBe(12345);

    const linuxMs = await readLocalProcessStartTimeMs(3000, {
      platform: "linux",
      clkTck: 100,
      readFile: async (p) => (p === "/proc/stat" ? "btime 1700000000\n" : sampleStat),
    });
    expect(linuxMs).toBe(1700000000 * 1000 + 123450);

    const psOut = "3000 100 3000 3000 S+ s001 00:05 Thu Oct  3 22:13:44 2026 claude claude\n";
    const table = parsePsTableOutput(psOut, 1);
    const macMs = await readLocalProcessStartTimeMs(3000, {
      platform: "darwin",
      psTableCache: { get: async () => ({ table, fromCache: false }) },
      processAlive: (pid) => pid === 3000,
    });
    expect(macMs).toBe(new Date(2026, 9, 3, 22, 13, 44, 0).getTime());
    // Exited process fails closed
    expect(
      await readLocalProcessStartTimeMs(3000, {
        platform: "darwin",
        psTableCache: { get: async () => ({ table, fromCache: false }) },
        processAlive: () => false,
      }),
    ).toBeNull();
  });

  it("enforces all 4 validation rules, rejects missing ancestors, skips remote panes, sorts out-of-order writes, and scrubs superseded PermissionRequest files", async () => {
    const eventsDir = join(dir, "tmux-events");
    const procStartMs = 1_700_000_000_000;
    const nowMs = procStartMs + 60_000;

    // Valid events written out of order (PostToolUse ts=2000, PermissionRequest ts=1500, UserPromptSubmit ts=1000)
    await writeEventFile(eventsDir, `pane-7-${procStartMs + 2000}-ev-501-aaaaaaaa.json`, {
      v: 1, paneId: "%7", agent: "claude", event: "PostToolUse", sessionId: SESSION_A,
      ts: procStartMs + 2000, pid: 501, ancestors: [501, 3000, 100], toolName: "Bash", toolUseId: "t1",
    });
    const supersededPermPath = await writeEventFile(eventsDir, `pane-7-${procStartMs + 1500}-perm-500-bbbbbbbb.json`, {
      v: 1, paneId: "%7", agent: "claude", event: "PermissionRequest", sessionId: SESSION_A,
      ts: procStartMs + 1500, pid: 500, ancestors: [500, 3000, 100], toolName: "Bash", toolInput: { command: "rm -rf x" },
    });
    await writeEventFile(eventsDir, `pane-7-${procStartMs + 1000}-ev-499-cccccccc.json`, {
      v: 1, paneId: "%7", agent: "claude", event: "UserPromptSubmit", sessionId: SESSION_A,
      ts: procStartMs + 1000, pid: 499, ancestors: [499, 3000, 100],
    });
    // Duplicate of UserPromptSubmit at exact same timestamp
    await writeEventFile(eventsDir, `pane-7-${procStartMs + 1000}-ev-498-dddddddd.json`, {
      v: 1, paneId: "%7", agent: "claude", event: "UserPromptSubmit", sessionId: SESSION_A,
      ts: procStartMs + 1000, pid: 498, ancestors: [498, 3000, 100],
    });

    // INVALID records that MUST all be rejected:
    // 1. Missing `ancestors` (must NOT inherit SessionStart's lenient fallback!)
    await writeEventFile(eventsDir, `pane-7-${procStartMs + 3000}-ev-502-11111111.json`, {
      v: 1, paneId: "%7", agent: "claude", event: "Stop", sessionId: SESSION_A,
      ts: procStartMs + 3000, pid: 502,
    });
    // 2. Wrong paneId inside JSON
    await writeEventFile(eventsDir, `pane-7-${procStartMs + 3100}-ev-503-22222222.json`, {
      v: 1, paneId: "%99", agent: "claude", event: "Stop", sessionId: SESSION_A,
      ts: procStartMs + 3100, pid: 503, ancestors: [503, 3000, 100],
    });
    // 3. Wrong sessionId
    await writeEventFile(eventsDir, `pane-7-${procStartMs + 3200}-ev-504-33333333.json`, {
      v: 1, paneId: "%7", agent: "claude", event: "Stop", sessionId: SESSION_B,
      ts: procStartMs + 3200, pid: 504, ancestors: [504, 3000, 100],
    });
    // 4. Ancestors do not contain live foreground PID 3000
    await writeEventFile(eventsDir, `pane-7-${procStartMs + 3300}-ev-505-44444444.json`, {
      v: 1, paneId: "%7", agent: "claude", event: "Stop", sessionId: SESSION_A,
      ts: procStartMs + 3300, pid: 505, ancestors: [505, 9999, 100],
    });
    // 5. Event timestamp at or before process start time (PID reuse / pre-start)
    await writeEventFile(eventsDir, `pane-7-${procStartMs}-ev-506-55555555.json`, {
      v: 1, paneId: "%7", agent: "claude", event: "Stop", sessionId: SESSION_A,
      ts: procStartMs, pid: 506, ancestors: [506, 3000, 100],
    });
    await writeEventFile(eventsDir, `pane-7-${procStartMs - 5000}-ev-507-66666666.json`, {
      v: 1, paneId: "%7", agent: "claude", event: "Stop", sessionId: SESSION_A,
      ts: procStartMs - 5000, pid: 507, ancestors: [507, 3000, 100],
    });
    // 6. Expired TTL event
    const expiredPath = await writeEventFile(eventsDir, `pane-7-${nowMs - HOOK_EVENT_TTL_MS - 1000}-ev-508-77777777.json`, {
      v: 1, paneId: "%7", agent: "claude", event: "Stop", sessionId: SESSION_A,
      ts: nowMs - HOOK_EVENT_TTL_MS - 1000, pid: 508, ancestors: [508, 3000, 100],
    });
    // 7. Symlinked event file (must be rejected and never unlinked)
    const outsideTarget = join(dir, "outside.json");
    await writeFile(
      outsideTarget,
      JSON.stringify({
        v: 1, paneId: "%7", agent: "claude", event: "Stop", sessionId: SESSION_A,
        ts: procStartMs + 4000, pid: 509, ancestors: [509, 3000, 100],
      }),
    );
    const symlinkPath = join(eventsDir, `pane-7-${procStartMs + 4000}-ev-509-88888888.json`);
    await symlink(outsideTarget, symlinkPath);

    // Remote pane check: must return [] and NEVER call readProcessStartTimeMs!
    const remoteStartSpy = vi.fn(async () => procStartMs);
    expect(
      await readValidatedHookEvents({
        eventsDir,
        filePrefix: "pane-7",
        idField: "paneId",
        expectedId: "%7",
        expectedAgent: "claude",
        expectedSessionId: SESSION_A,
        livePids: new Set([3000]),
        isLocal: false,
        readProcessStartTimeMs: remoteStartSpy,
        now: () => nowMs,
      }),
    ).toEqual([]);
    expect(remoteStartSpy).not.toHaveBeenCalled();

    // Unreadable process start time (null): fails closed -> returns []
    expect(
      await readValidatedHookEvents({
        eventsDir,
        filePrefix: "pane-7",
        idField: "paneId",
        expectedId: "%7",
        expectedAgent: "claude",
        expectedSessionId: SESSION_A,
        livePids: new Set([3000]),
        isLocal: true,
        readProcessStartTimeMs: async () => null,
        now: () => nowMs,
        pruneStaleFiles: false,
      }),
    ).toEqual([]);

    // Valid local read: returns only the 3 valid deduplicated events in timestamp order, and scrubs superseded perm + expired file
    const events = await readValidatedHookEvents({
      eventsDir,
      filePrefix: "pane-7",
      idField: "paneId",
      expectedId: "%7",
      expectedAgent: "claude",
      expectedSessionId: SESSION_A,
      livePids: new Set([3000]),
      isLocal: true,
      readProcessStartTimeMs: async () => procStartMs,
      now: () => nowMs,
    });
    expect(events.map((e) => e.event)).toEqual(["UserPromptSubmit", "PermissionRequest", "PostToolUse"]);
    expect(deriveHookStatus(events)).toMatchObject({
      status: "working",
      latestEvent: "PostToolUse",
      hasData: true,
      activePermission: null,
    });

    // Give fire-and-forget best-effort unlinks a tick to settle
    await new Promise((r) => setTimeout(r, 20));
    expect(existsSync(supersededPermPath)).toBe(false);
    expect(existsSync(expiredPath)).toBe(false);
    expect((await lstat(symlinkPath)).isSymbolicLink()).toBe(true);
    expect(existsSync(outsideTarget)).toBe(true);
  });

  it("derives unknown on empty events (never idle/finished/approved) and handles subagent permissions accurately", () => {
    expect(deriveHookStatus([])).toEqual({
      status: "unknown",
      latestEvent: null,
      latestEventTs: null,
      hasData: false,
      activePermission: null,
    });

    const mk = (event: HookEventRecord["event"], ts: number, agentId?: string): HookEventRecord => ({
      v: 1,
      id: "%7",
      agent: "claude",
      event,
      sessionId: SESSION_A,
      ts,
      pid: 100,
      ancestors: [100, 3000],
      ...(agentId ? { agentId } : {}),
      fileName: `pane-7-${ts}-ev-100-00000000.json`,
    });

    // Main working + subagent PermissionRequest -> blocked
    const subBlocked = deriveHookStatus([mk("UserPromptSubmit", 1000), mk("PermissionRequest", 1100, "sub-1")]);
    expect(subBlocked.status).toBe("blocked");
    expect(subBlocked.activePermission?.agentId).toBe("sub-1");

    // Subagent PostToolUse clears subagent permission -> back to working
    expect(
      deriveHookStatus([
        mk("UserPromptSubmit", 1000),
        mk("PermissionRequest", 1100, "sub-1"),
        mk("PostToolUse", 1200, "sub-1"),
      ]).status,
    ).toBe("working");

    // Subagent Stop does NOT mark main agent idle
    expect(deriveHookStatus([mk("UserPromptSubmit", 1000), mk("Stop", 1300, "sub-1")]).status).toBe("working");

    // Main Stop / StopFailure / Interrupt -> idle
    expect(deriveHookStatus([mk("UserPromptSubmit", 1000), mk("Stop", 1400)]).status).toBe("idle");
    expect(deriveHookStatus([mk("UserPromptSubmit", 1000), mk("StopFailure", 1400)]).status).toBe("idle");
    expect(deriveHookStatus([mk("UserPromptSubmit", 1000), mk("Interrupt", 1400)]).status).toBe("idle");
  });

  it("does not double-consume a sibling PermissionRequest across repeated readValidatedHookEvents polls", async () => {
    const eventsDir = join(dir, "tmux-events");
    const procStartMs = 1_700_000_000_000;
    const nowMs = procStartMs + 60_000;

    // Out-of-order case: two same-scope Bash perms and one unmarked PostToolUse(Bash) all present on disk
    const perm1Path = await writeEventFile(eventsDir, `pane-7-${procStartMs + 1000}-perm-500-11111111.json`, {
      v: 1, paneId: "%7", agent: "claude", event: "PermissionRequest", sessionId: SESSION_A,
      ts: procStartMs + 1000, pid: 500, ancestors: [500, 3000], toolName: "Bash", toolInput: { command: "cmd-1" },
    });
    const perm2Path = await writeEventFile(eventsDir, `pane-7-${procStartMs + 1100}-perm-501-22222222.json`, {
      v: 1, paneId: "%7", agent: "claude", event: "PermissionRequest", sessionId: SESSION_A,
      ts: procStartMs + 1100, pid: 501, ancestors: [501, 3000], toolName: "Bash", toolInput: { command: "cmd-2" },
    });
    await writeEventFile(eventsDir, `pane-7-${procStartMs + 1200}-ev-502-33333333.json`, {
      v: 1, paneId: "%7", agent: "claude", event: "PostToolUse", sessionId: SESSION_A,
      ts: procStartMs + 1200, pid: 502, ancestors: [502, 3000], toolName: "Bash", toolUseId: "toolu_1",
    });

    const readOnce = () =>
      readValidatedHookEvents({
        eventsDir,
        filePrefix: "pane-7",
        idField: "paneId",
        expectedId: "%7",
        expectedAgent: "claude",
        expectedSessionId: SESSION_A,
        livePids: new Set([3000]),
        isLocal: true,
        readProcessStartTimeMs: async () => procStartMs,
        now: () => nowMs,
      });

    // Poll 1: sees perm2 pending; must NOT unlink perm1 while perm2 is still active in the same scope
    const pending1 = listPendingHookPermissions(await readOnce());
    expect(pending1).toHaveLength(1);
    expect(pending1[0]?.toolInput).toEqual({ command: "cmd-2" });
    await new Promise((r) => setTimeout(r, 20));
    expect(existsSync(perm1Path)).toBe(true);
    expect(existsSync(perm2Path)).toBe(true);

    // Poll 2: must STILL see perm2 pending (no double-consumption!)
    const pending2 = listPendingHookPermissions(await readOnce());
    expect(pending2).toHaveLength(1);
    expect(pending2[0]?.toolInput).toEqual({ command: "cmd-2" });

    // Once the second PostToolUse(Bash) arrives, both perms are resolved and scrubbed on disk
    await writeEventFile(eventsDir, `pane-7-${procStartMs + 1300}-ev-503-44444444.json`, {
      v: 1, paneId: "%7", agent: "claude", event: "PostToolUse", sessionId: SESSION_A,
      ts: procStartMs + 1300, pid: 503, ancestors: [503, 3000], toolName: "Bash", toolUseId: "toolu_2",
    });
    expect(listPendingHookPermissions(await readOnce())).toEqual([]);
    await new Promise((r) => setTimeout(r, 20));
    expect(existsSync(perm1Path)).toBe(false);
    expect(existsSync(perm2Path)).toBe(false);
  });
});

describe("tmux shadow comparison, diagnostics privacy allowlist, and zero behavior change", () => {
  it("distinguishes agreements, noData, transient skew, known postApprovalRunning divergence, and sustained disagreements by category", () => {
    const tracker = new TmuxHookShadowTracker({ minSustainedPolls: 2, minSustainedMs: 1500 });
    expect(tracker.snapshot()).toBeNull();

    const noData = deriveHookStatus([]);
    const mkDerived = (
      status: "idle" | "working" | "blocked",
      latestEvent: HookEventRecord["event"],
    ) => ({ status, latestEvent, latestEventTs: 1000, hasData: true, activePermission: null });

    // No data + agreement
    tracker.observe("tmux:%1", "idle", noData, 0);
    tracker.observe("tmux:%1", "working", mkDerived("working", "UserPromptSubmit"), 2000);

    // 1-poll transient skew (hook=working, screen=idle at t=4000, then agrees at t=6000) -> NOT a sustained disagreement
    tracker.observe("tmux:%1", "idle", mkDerived("working", "UserPromptSubmit"), 4000);
    tracker.observe("tmux:%1", "idle", mkDerived("idle", "Stop"), 6000);

    // Burst polls within <1500ms do NOT count as sustained yet
    tracker.observe("tmux:%1", "working", mkDerived("blocked", "PermissionRequest"), 8000);
    tracker.observe("tmux:%1", "working", mkDerived("blocked", "PermissionRequest"), 8500);
    expect(tracker.snapshot()?.knownDivergences.postApprovalRunning).toBe(0);

    // Third poll crosses >= 1500ms -> counted as known normal divergence (postApprovalRunning), NOT disagreement!
    tracker.observe("tmux:%1", "working", mkDerived("blocked", "PermissionRequest"), 9600);
    expect(tracker.snapshot()?.knownDivergences.postApprovalRunning).toBe(1);
    expect(tracker.snapshot()?.disagreements.total).toBe(0);

    // Sustained real disagreement: hook=working vs screen=idle across >= 2 polls & >= 1500ms
    tracker.observe("tmux:%2", "idle", mkDerived("working", "PostToolUse"), 10_000);
    tracker.observe("tmux:%2", "idle", mkDerived("working", "PostToolUse"), 12_000);

    // Sustained real disagreement: hook=idle vs screen=blocked (e.g. /model picker)
    tracker.observe("tmux:%3", "blocked", mkDerived("idle", "Stop"), 10_000);
    tracker.observe("tmux:%3", "blocked", mkDerived("idle", "Stop"), 12_000);

    expect(tracker.snapshot()).toEqual({
      totalObservations: 11,
      comparedSamples: 4,
      agreementRateBps: 5000,
      agreementRatePct: 50,
      agreements: 2,
      noData: 1,
      transientSkew: 1,
      knownDivergences: { postApprovalRunning: 1 },
      disagreements: {
        total: 2,
        hookBlockedScreenIdle: 0,
        hookWorkingScreenIdle: 1,
        hookWorkingScreenBlocked: 0,
        hookIdleScreenWorking: 0,
        hookIdleScreenBlocked: 1,
        other: 0,
      },
    });
  });

  it("computes floored integer agreementRateBps and agreementRatePct (never rounding 99.9% up to 100%) and omits rates when comparedSamples is 0", () => {
    const mkDerived = (status: "idle" | "working" | "blocked", latestEvent: HookEventRecord["event"]) => ({
      status,
      latestEvent,
      latestEventTs: 1000,
      hasData: true,
      activePermission: null,
    });

    // 999 agreements + 1 sustained disagreement = 1000 compared -> 9990 bps, 99% (never 100%)
    const tracker = new TmuxHookShadowTracker({ minSustainedPolls: 2, minSustainedMs: 1500 });
    for (let i = 0; i < 999; i++) {
      tracker.observe("tmux:%1", "working", mkDerived("working", "UserPromptSubmit"), i * 1000);
    }
    tracker.observe("tmux:%1", "idle", mkDerived("working", "PostToolUse"), 2_000_000);
    tracker.observe("tmux:%1", "idle", mkDerived("working", "PostToolUse"), 2_002_000);

    expect(tracker.snapshot()).toMatchObject({
      totalObservations: 1001,
      comparedSamples: 1000,
      agreementRateBps: 9990,
      agreementRatePct: 99,
      agreements: 999,
      disagreements: { total: 1, hookWorkingScreenIdle: 1 },
    });

    // Exact 100% agreement -> 10000 bps, 100%
    const perfect = new TmuxHookShadowTracker();
    perfect.observe("tmux:%1", "idle", mkDerived("idle", "Stop"), 0);
    expect(perfect.snapshot()).toMatchObject({
      totalObservations: 1,
      comparedSamples: 1,
      agreementRateBps: 10000,
      agreementRatePct: 100,
    });

    // Zero compared samples (noData only) -> omits agreementRateBps and agreementRatePct
    const noDataOnly = new TmuxHookShadowTracker();
    noDataOnly.observe("tmux:%1", "idle", deriveHookStatus([]), 0);
    const noDataSnap = noDataOnly.snapshot()!;
    expect(noDataSnap.totalObservations).toBe(1);
    expect(noDataSnap.comparedSamples).toBe(0);
    expect(noDataSnap.agreementRateBps).toBeUndefined();
    expect(noDataSnap.agreementRatePct).toBeUndefined();
  });

  it("buildDiagnostics allowlists ONLY integer counters for hookStatusComparison, rejects spoofed rates/floats, and strips any stray sensitive fields", () => {
    const out = buildDiagnostics({
      pluginVersion: "1.0.0",
      piEnabled: true,
      backend: { connected: true, version: "tmux 3.5a", error: null },
      companion: { state: "current" },
      agents: [],
      hookStatusComparison: {
        totalObservations: 1, // spoofed below sum (10 + 2 + 3 + 2 = 17)
        comparedSamples: 999, // spoofed
        agreementRateBps: 10000, // spoofed
        agreementRatePct: 100, // spoofed
        agreements: 10,
        noData: 2,
        transientSkew: 1,
        knownDivergences: {
          postApprovalRunning: 3,
          ...({ secretCommand: "rm -rf /secret" } as object),
        },
        disagreements: {
          total: 2,
          hookBlockedScreenIdle: 1,
          hookWorkingScreenIdle: 1,
          hookWorkingScreenBlocked: 0,
          hookIdleScreenWorking: 0,
          hookIdleScreenBlocked: 0,
          other: 0,
          ...({ sessionId: SESSION_A, prompt: "secret prompt", path: "/Users/alice/secret" } as object),
        },
        ...({ paneId: "tmux:%7", rawCmd: "curl secret" } as object),
      } as DiagnosticsInput["hookStatusComparison"],
    });
    expect(diagnosticsSchema.parse(out).hookStatusComparison).toEqual({
      totalObservations: 17,
      comparedSamples: 12,
      agreementRateBps: 8333,
      agreementRatePct: 83,
      agreements: 10,
      noData: 2,
      transientSkew: 1,
      knownDivergences: { postApprovalRunning: 3 },
      disagreements: {
        total: 2,
        hookBlockedScreenIdle: 1,
        hookWorkingScreenIdle: 1,
        hookWorkingScreenBlocked: 0,
        hookIdleScreenWorking: 0,
        hookIdleScreenBlocked: 0,
        other: 0,
      },
    });
    const serialized = JSON.stringify(out);
    for (const leaked of ["rm -rf", SESSION_A, "secret prompt", "/Users/alice", "tmux:%7", "curl secret"]) {
      expect(serialized).not.toContain(leaked);
    }

    // Floats and negative values are coerced to 0; comparedSamples === 0 omits spoofed derived rates
    const zeroed = buildDiagnostics({
      pluginVersion: "1.0.0",
      piEnabled: true,
      backend: { connected: true, version: "tmux 3.5a", error: null },
      companion: { state: "current" },
      agents: [],
      hookStatusComparison: {
        totalObservations: 4.5,
        comparedSamples: 50,
        agreementRateBps: 9999,
        agreementRatePct: 99,
        agreements: 3.7,
        noData: -2,
        transientSkew: Number.NaN,
        knownDivergences: { postApprovalRunning: 1.2 },
        disagreements: {
          total: 2.5,
          hookBlockedScreenIdle: 0,
          hookWorkingScreenIdle: 0,
          hookWorkingScreenBlocked: 0,
          hookIdleScreenWorking: 0,
          hookIdleScreenBlocked: 0,
          other: 0,
        },
      } as DiagnosticsInput["hookStatusComparison"],
    });
    expect(zeroed.hookStatusComparison).toEqual({
      totalObservations: 0,
      comparedSamples: 0,
      agreements: 0,
      noData: 0,
      transientSkew: 0,
      knownDivergences: { postApprovalRunning: 0 },
      disagreements: {
        total: 0,
        hookBlockedScreenIdle: 0,
        hookWorkingScreenIdle: 0,
        hookWorkingScreenBlocked: 0,
        hookIdleScreenWorking: 0,
        hookIdleScreenBlocked: 0,
        other: 0,
      },
    });
  });

  it("produces 100% identical TmuxClient agent_status, state_change_seq, completion_seq, and keystroke delivery with vs without conflicting hook event records", async () => {
    const procStartMs = 1_700_000_000_000;
    const stateDirWith = join(dir, "with-sessions");
    const eventsDirWith = join(dir, "with-events");
    const stateDirWithout = join(dir, "without-sessions");
    const eventsDirWithout = join(dir, "without-events");

    // Seed SessionStart hook in both so both resolve the same sessionId
    for (const sdir of [stateDirWith, stateDirWithout]) {
      await mkdir(sdir, { recursive: true });
      await writeFile(
        join(sdir, "pane-1.json"),
        JSON.stringify({
          paneId: "%1",
          agent: "claude",
          kind: "id",
          value: SESSION_A,
          pid: 4001,
          ancestors: [4001, 3000, 100],
          updatedAt: new Date(procStartMs + 500).toISOString(),
        }),
      );
    }

    // Seed CONFLICTING hook events ONLY in `eventsDirWith` (hook says PermissionRequest/blocked while screen cycles idle -> working -> idle!)
    await writeEventFile(eventsDirWith, `pane-1-${procStartMs + 1000}-perm-4002-12345678.json`, {
      v: 1,
      paneId: "%1",
      agent: "claude",
      event: "PermissionRequest",
      sessionId: SESSION_A,
      ts: procStartMs + 1000,
      pid: 4002,
      ancestors: [4002, 3000, 100],
      toolName: "Bash",
      toolInput: { command: "echo hi" },
    });

    const screens = [
      "❯ \n? for shortcuts\n",
      "⠋ Working...\nesc to interrupt\n",
      "⠋ Still working...\nesc to interrupt\n",
      "❯ \n? for shortcuts\n",
      "❯ \n? for shortcuts\n",
    ];
    const paneRow = [
      "%1", "$0", "work", "@0", "main", "0", "1", "/repo", "100", "/dev/pts/1", "claude", "0", "0", "0", "120", "40", "claude",
    ].join(TMUX_FIELD_SEP);

    const makeHarness = (stateDir: string, eventsDir: string) => {
      let screenIdx = 0;
      let clockMs = procStartMs + 5000;
      const sentCommands: string[][] = [];
      const execTmux: TmuxExecFn = async (args) => {
        if (args[0] === "list-panes") return { stdout: `${paneRow}\n`, stderr: "" };
        if (args[0] === "capture-pane") {
          const text = screens[Math.min(screenIdx, screens.length - 1)]!;
          return { stdout: text, stderr: "" };
        }
        sentCommands.push([...args]);
        return { stdout: "", stderr: "" };
      };
      const inspectProcess = async (): Promise<PaneProcessInfo> => ({
        pane_id: "tmux:%1",
        shell_pid: 100,
        foreground_process_group_id: 3000,
        tty: "/dev/pts/1",
        foreground_processes: [
          { pid: 3000, name: "claude", argv0: "claude", argv: ["claude"], cmdline: "claude", cwd: "/repo" },
        ],
      });
      const client = createTmuxClient({
        execTmux,
        inspectProcess,
        hookStore: { stateDir, eventsDir },
        snapshotCacheTtlMs: 0,
        promptEnterDelayMs: 0,
        now: () => clockMs,
        readProcessStartTimeMs: async () => procStartMs,
      });
      return {
        client,
        sentCommands,
        advance(nextScreen: number, deltaMs = 2000) {
          screenIdx = nextScreen;
          clockMs += deltaMs;
        },
      };
    };

    const withHooks = makeHarness(stateDirWith, eventsDirWith);
    const withoutHooks = makeHarness(stateDirWithout, eventsDirWithout);

    try {
      for (let i = 0; i < screens.length; i++) {
        withHooks.advance(i, 2000);
        withoutHooks.advance(i, 2000);
        const snapWith = await withHooks.client.snapshotState();
        const snapWithout = await withoutHooks.client.snapshotState();
        // ZERO behavior change: exact equality of panes & agents (status, state_change_seq, completion_seq, revision, interactive_ready)
        expect(snapWith).toEqual(snapWithout);
      }

      // Prompt delivery also behaves identically even though hook records say PermissionRequest/blocked!
      const promptWith = await withHooks.client.agentPrompt({ target: "tmux:%1", text: "hello", expectedPid: 3000 });
      const promptWithout = await withoutHooks.client.agentPrompt({ target: "tmux:%1", text: "hello", expectedPid: 3000 });
      expect(promptWith).toEqual(promptWithout);
      expect(withHooks.sentCommands).toEqual(withoutHooks.sentCommands);

      // Shadow comparison counters WERE recorded cleanly on `withHooks`, and `noData` on `withoutHooks`
      expect(withHooks.client.getHookStatusComparison()).toEqual({
        totalObservations: 5,
        comparedSamples: 1,
        agreementRateBps: 0,
        agreementRatePct: 0,
        agreements: 0,
        noData: 0,
        transientSkew: 1,
        knownDivergences: { postApprovalRunning: 1 },
        disagreements: {
          total: 1,
          hookBlockedScreenIdle: 1,
          hookWorkingScreenIdle: 0,
          hookWorkingScreenBlocked: 0,
          hookIdleScreenWorking: 0,
          hookIdleScreenBlocked: 0,
          other: 0,
        },
      });
      expect(withoutHooks.client.getHookStatusComparison()).toEqual({
        totalObservations: 5,
        comparedSamples: 0,
        agreements: 0,
        noData: 5,
        transientSkew: 0,
        knownDivergences: { postApprovalRunning: 0 },
        disagreements: {
          total: 0,
          hookBlockedScreenIdle: 0,
          hookWorkingScreenIdle: 0,
          hookWorkingScreenBlocked: 0,
          hookIdleScreenWorking: 0,
          hookIdleScreenBlocked: 0,
          other: 0,
        },
      });
    } finally {
      withHooks.client.dispose();
      withoutHooks.client.dispose();
    }
  });

  it("emits session-salted toolInputHash matching TypeScript computeHookToolInputHash on PostToolUse/PostToolUseFailure without leaking tool_input (#387)", async () => {
    const scriptPath = join(dir, HOOK_SCRIPT_NAME);
    await writeFile(
      scriptPath,
      buildShellHookScript({ agent: "claude", idFields: ["session_id"], pathFields: ["transcript_path"] }),
      { mode: 0o700 },
    );
    await chmod(scriptPath, 0o700);

    const tmuxEvents = join(dir, "tmux-events");
    const env = {
      ...process.env,
      TMUX_PANE: "%9",
      PASEO_MUX_TMUX_EVENTS_DIR: tmuxEvents,
      HERDR_ENV: "0",
      HC_TERMINAL_ID: "",
      REX_BLOCK: "",
    };

    const cases: Array<{ event: "PostToolUse" | "PostToolUseFailure"; toolName: string; toolInput: Record<string, unknown> }> = [
      {
        event: "PostToolUse",
        toolName: "Bash",
        toolInput: { description: "Run touch", command: "touch qa-hook-deny.txt", timeout: 5000 },
      },
      {
        event: "PostToolUseFailure",
        toolName: "Bash",
        toolInput: { command: "ls '中文\n\t路径'", nested: { z: 1.0, a: [true, false, null, -0, 2.5] } },
      },
      {
        event: "PostToolUseFailure",
        toolName: "Edit",
        toolInput: { file_path: "/tmp/demo.ts", old_string: "a", new_string: "b", replace_all: false },
      },
      {
        event: "PostToolUse",
        toolName: "Bash",
        // Numeric-index keys and literal `__proto__` own property must sort identically to Python `sort_keys=True`.
        toolInput: JSON.parse('{"10":"a","2":"b","!":"c","__proto__":{"k":1},"z":2}') as Record<string, unknown>,
      },
    ];

    for (let i = 0; i < cases.length; i++) {
      const c = cases[i]!;
      const res = await runHookScript(
        scriptPath,
        JSON.stringify({
          hook_event_name: c.event,
          session_id: SESSION_A,
          tool_name: c.toolName,
          tool_use_id: `toolu_hash_${i}`,
          tool_input: c.toolInput,
          error: "SECRET_ERROR_LEAK_GUARD",
          tool_response: { stdout: "SECRET_OUTPUT_LEAK_GUARD" },
        }),
        env,
      );
      expect(res.code).toBe(0);
      expect(res.stdout).toBe("");
    }

    const files = (await readdir(tmuxEvents)).sort();
    expect(files).toHaveLength(cases.length);
    for (const f of files) {
      const raw = await readFile(join(tmuxEvents, f), "utf8");
      expect(raw).not.toContain("qa-hook-deny.txt");
      expect(raw).not.toContain("SECRET_ERROR_LEAK_GUARD");
      expect(raw).not.toContain("SECRET_OUTPUT_LEAK_GUARD");
      expect(raw).not.toContain("toolInput\":");
    }

    const parsed = await readValidatedHookEvents({
      eventsDir: tmuxEvents,
      filePrefix: "pane-9",
      idField: "paneId",
      expectedId: "%9",
      expectedAgent: "claude",
      expectedSessionId: SESSION_A,
      livePids: new Set([process.pid]),
      isLocal: true,
      readProcessStartTimeMs: async () => 1,
      pruneStaleFiles: false,
    });
    expect(parsed).toHaveLength(cases.length);
    for (let i = 0; i < cases.length; i++) {
      const c = cases[i]!;
      const ev = parsed.find((e) => e.toolUseId === `toolu_hash_${i}`);
      expect(ev?.toolInputHash).toBe(computeHookToolInputHash(SESSION_A, c.toolName, c.toolInput));
      expect(ev?.toolInputHash).toMatch(/^[0-9a-f]{32}$/);
    }

    // Malformed toolInputHash values on disk must be ignored by readValidatedHookEvents.
    const badPath = join(tmuxEvents, `pane-9-${Date.now()}-ev-${process.pid}-deadbeef.json`);
    await writeFile(
      badPath,
      JSON.stringify({
        v: 1,
        paneId: "%9",
        agent: "claude",
        event: "PostToolUseFailure",
        sessionId: SESSION_A,
        ts: Date.now(),
        pid: process.pid,
        ancestors: [process.pid],
        toolName: "Bash",
        toolUseId: "toolu_bad_hash",
        toolInputHash: "NOT-A-VALID-HEX-HASH",
      }),
      { mode: 0o600 },
    );
    const withBad = await readValidatedHookEvents({
      eventsDir: tmuxEvents,
      filePrefix: "pane-9",
      idField: "paneId",
      expectedId: "%9",
      expectedAgent: "claude",
      expectedSessionId: SESSION_A,
      livePids: new Set([process.pid]),
      isLocal: true,
      readProcessStartTimeMs: async () => 1,
      pruneStaleFiles: false,
    });
    const badEv = withBad.find((e) => e.toolUseId === "toolu_bad_hash");
    expect(badEv).toBeDefined();
    expect(badEv?.toolInputHash).toBeUndefined();
  });

  it("correlates parallel same-tool PermissionRequest and PostToolUse/PostToolUseFailure by toolInputHash while preserving legacy missing-hash fallback (#409)", async () => {
    const hashA = computeHookToolInputHash(SESSION_A, "Bash", { command: "rm -rf /tmp/target" })!;
    const hashB = computeHookToolInputHash(SESSION_A, "Bash", { command: "git status" })!;
    const hashC = computeHookToolInputHash(SESSION_A, "Bash", { command: "npm test" })!;

    const mk = (
      event: HookEventRecord["event"],
      ts: number,
      extra: Partial<HookEventRecord> = {},
    ): HookEventRecord => ({
      v: 1,
      id: "%7",
      agent: "claude",
      event,
      sessionId: SESSION_A,
      ts,
      pid: 100,
      ancestors: [100, 3000],
      fileName: `pane-7-${ts}-${event === "PermissionRequest" ? "perm" : "ev"}-100-00000000.json`,
      ...extra,
    });

    // 1. Parallel auto-approved Bash(git status) finishes while Bash(rm -rf /tmp/target) awaits approval:
    //    distinct toolInputHash MUST NOT pop the pending PermissionRequest (status remains "blocked").
    const parallelEvents = [
      mk("UserPromptSubmit", 1000),
      mk("PermissionRequest", 1100, { toolName: "Bash", toolInputHash: hashA, fileName: "pane-7-1100-perm-1-aaaaaaaa.json" }),
      mk("PostToolUse", 1200, { toolName: "Bash", toolInputHash: hashB, toolUseId: "toolu_auto_1" }),
      mk("PostToolUseFailure", 1250, { toolName: "Bash", toolInputHash: hashC, toolUseId: "toolu_auto_2" }),
    ];
    const pendingParallel = listPendingHookPermissions(parallelEvents);
    expect(pendingParallel).toHaveLength(1);
    expect(pendingParallel[0]?.toolInputHash).toBe(hashA);
    expect(deriveHookStatus(parallelEvents)).toMatchObject({
      status: "blocked",
      latestEvent: "PermissionRequest",
      latestEventTs: 1100,
      hasData: true,
    });

    // 2. When two same-tool PermissionRequests are queued, PostToolUse pops ONLY the matching hash (even if second).
    const twoQueued = [
      mk("UserPromptSubmit", 1000),
      mk("PermissionRequest", 1100, { toolName: "Bash", toolInputHash: hashA, fileName: "pane-7-1100-perm-1-aaaaaaaa.json" }),
      mk("PermissionRequest", 1150, { toolName: "Bash", toolInputHash: hashB, fileName: "pane-7-1150-perm-2-bbbbbbbb.json" }),
      mk("PostToolUse", 1200, { toolName: "Bash", toolInputHash: hashB, toolUseId: "toolu_b" }),
    ];
    const afterMatchB = listPendingHookPermissions(twoQueued);
    expect(afterMatchB).toHaveLength(1);
    expect(afterMatchB[0]?.toolInputHash).toBe(hashA);

    // 3. Matching PostToolUse / PostToolUseFailure DOES pop the pending PermissionRequest -> back to "working".
    const resolvedByMatch = [
      ...parallelEvents,
      mk("PostToolUse", 1300, { toolName: "Bash", toolInputHash: hashA, toolUseId: "toolu_a" }),
    ];
    expect(listPendingHookPermissions(resolvedByMatch)).toEqual([]);
    expect(deriveHookStatus(resolvedByMatch)).toMatchObject({ status: "working", latestEvent: "PostToolUse" });

    // 4. Legacy fallback: missing toolInputHash on either PermissionRequest or PostToolUse still pops by toolName.
    expect(
      listPendingHookPermissions([
        mk("PermissionRequest", 1100, { toolName: "Bash" }),
        mk("PostToolUse", 1200, { toolName: "Bash", toolInputHash: hashA }),
      ]),
    ).toEqual([]);
    expect(
      listPendingHookPermissions([
        mk("PermissionRequest", 1100, { toolName: "Bash", toolInputHash: hashA }),
        mk("PostToolUse", 1200, { toolName: "Bash" }),
      ]),
    ).toEqual([]);

    // 5. End-to-end with hook script + readValidatedHookEvents:
    //    - preserves waiting PermissionRequest across unrelated parallel same-tool PostToolUse
    //    - preserves two distinct same-ms PermissionRequests without deduplicating them away
    //    - unlinks only matching perm on disk when matching PostToolUse arrives
    const scriptPath = join(dir, HOOK_SCRIPT_NAME);
    await writeFile(
      scriptPath,
      buildShellHookScript({ agent: "claude", idFields: ["session_id"], pathFields: ["transcript_path"] }),
      { mode: 0o755 },
    );
    const tmuxEvents = join(dir, "tmux-events-hash");
    const env = {
      HOME: dir,
      TMUX_PANE: "%7",
      PASEO_MUX_TMUX_EVENTS_DIR: tmuxEvents,
      HERDR_ENV: "0",
      HC_TERMINAL_ID: "",
      REX_BLOCK: "",
    };
    const procStartMs = Date.now() - 10_000;

    expect(
      (
        await runHookScript(
          scriptPath,
          JSON.stringify({
            hook_event_name: "PermissionRequest",
            session_id: SESSION_A,
            tool_name: "Bash",
            tool_input: { command: "rm -rf /tmp/target" },
          }),
          env,
        )
      ).code,
    ).toBe(0);
    const permAFile = (await readdir(tmuxEvents)).find((n) => n.includes("-perm-"))!;
    expect(permAFile).toBeDefined();

    // Parallel auto-approved Bash(git status) finishes -> must NOT unlink permAFile or set prunedPerm.
    expect(
      (
        await runHookScript(
          scriptPath,
          JSON.stringify({
            hook_event_name: "PostToolUse",
            session_id: SESSION_A,
            tool_name: "Bash",
            tool_use_id: "toolu_auto_git",
            tool_input: { command: "git status" },
          }),
          env,
        )
      ).code,
    ).toBe(0);
    expect(existsSync(join(tmuxEvents, permAFile))).toBe(true);
    const postEvFile = (await readdir(tmuxEvents)).find((n) => !n.includes("-perm-"))!;
    const postEvRec = JSON.parse(await readFile(join(tmuxEvents, postEvFile), "utf8")) as Record<string, unknown>;
    expect(postEvRec.prunedPerm).toBeUndefined();

    // Server reader parses toolInputHash on PermissionRequest and still reports status: "blocked"!
    const readEvents = () =>
      readValidatedHookEvents({
        eventsDir: tmuxEvents,
        filePrefix: "pane-7",
        idField: "paneId",
        expectedId: "%7",
        expectedAgent: "claude",
        expectedSessionId: SESSION_A,
        livePids: new Set([process.pid]),
        isLocal: true,
        readProcessStartTimeMs: async () => procStartMs,
      });
    const eventsAfterOther = await readEvents();
    const pendingAfterOther = listPendingHookPermissions(eventsAfterOther);
    expect(pendingAfterOther).toHaveLength(1);
    expect(pendingAfterOther[0]?.toolInputHash).toBe(hashA);
    expect(deriveHookStatus(eventsAfterOther)).toMatchObject({ status: "blocked", latestEvent: "PermissionRequest" });

    // Matching PostToolUse(Bash, rm -rf /tmp/target) unlinks permAFile and sets prunedPerm: true.
    expect(
      (
        await runHookScript(
          scriptPath,
          JSON.stringify({
            hook_event_name: "PostToolUse",
            session_id: SESSION_A,
            tool_name: "Bash",
            tool_use_id: "toolu_match_rm",
            tool_input: { command: "rm -rf /tmp/target" },
          }),
          env,
        )
      ).code,
    ).toBe(0);
    expect(existsSync(join(tmuxEvents, permAFile))).toBe(false);
    expect(listPendingHookPermissions(await readEvents())).toEqual([]);

    // Same-millisecond parallel PermissionRequests with different toolInputHash are NOT collapsed by dedup.
    const sameMsDir = join(dir, "same-ms-events");
    const sameTs = procStartMs + 2000;
    await writeEventFile(sameMsDir, `pane-7-${sameTs}-perm-101-11111111.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "PermissionRequest",
      sessionId: SESSION_A,
      ts: sameTs,
      pid: 101,
      ancestors: [101, process.pid],
      toolName: "Bash",
      toolInputHash: hashA,
      toolInput: { command: "rm -rf /tmp/target" },
    });
    await writeEventFile(sameMsDir, `pane-7-${sameTs}-perm-102-22222222.json`, {
      v: 1,
      paneId: "%7",
      agent: "claude",
      event: "PermissionRequest",
      sessionId: SESSION_A,
      ts: sameTs,
      pid: 102,
      ancestors: [102, process.pid],
      toolName: "Bash",
      toolInputHash: hashB,
      toolInput: { command: "git status" },
    });
    const sameMsParsed = await readValidatedHookEvents({
      eventsDir: sameMsDir,
      filePrefix: "pane-7",
      idField: "paneId",
      expectedId: "%7",
      expectedAgent: "claude",
      expectedSessionId: SESSION_A,
      livePids: new Set([process.pid]),
      isLocal: true,
      readProcessStartTimeMs: async () => procStartMs,
      pruneStaleFiles: false,
    });
    expect(sameMsParsed).toHaveLength(2);
    expect(sameMsParsed.map((e) => e.toolInputHash).sort()).toEqual([hashA, hashB].sort());
  });
});
