import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AGY_HOOK_TIMEOUT_SEC,
  buildShellHookScript,
  CLAUDE_PERMISSION_DECISION_MIN_VERSION,
  CLAUDE_PERMISSION_DECISION_TIMEOUT_SEC,
  HOOK_APPROVAL_DECISION_MARKER,
  HOOK_DECISION_SOCKET_NAME,
  HOOK_DECISION_SOCKET_SUBDIR,
  HOOK_EVENTS_MARKER,
  HOOK_SCRIPT_NAME,
  main as runInstallTmuxHooks,
  parseClaudeSemver,
  selectClaudeHookEvents,
  upsertAgyHookConfig,
  upsertClaudeLikeHookConfig,
} from "../scripts/install-tmux-hooks.mjs";
import {
  HookDecisionServer,
  type HookDecisionConnection,
  type HookWireRequest,
} from "../server/hook-decision-server.js";
import { inspectHooksStatus, installHooks, planTargets } from "../server/hooks-installer-core.mjs";
import {
  computeHookSocketFallbackDir,
  MAX_UNIX_SOCKET_PATH_BYTES,
  resolveHookSocketPath,
} from "../server/hook-socket-path.mjs";

const SESSION_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

let dir: string;
const extraCleanupPaths: string[] = [];

beforeEach(async () => {
  // Use `/tmp` so primary `<home>/.local/state/paseo-mux/hook/s` stays well under macOS's 100-byte sun_path ceiling.
  dir = await mkdtemp(join("/tmp", "pmx-ih-"));
  extraCleanupPaths.length = 0;
});

afterEach(async () => {
  for (const p of extraCleanupPaths.splice(0)) {
    await rm(p, { recursive: true, force: true });
  }
  await rm(dir, { recursive: true, force: true });
});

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

async function writeClaudeHookScript(targetDir: string, permissionDecisions = true): Promise<string> {
  const scriptPath = join(targetDir, HOOK_SCRIPT_NAME);
  const script = buildShellHookScript({
    agent: "claude",
    idFields: ["session_id"],
    pathFields: ["transcript_path"],
    permissionDecisions,
  });
  await writeFile(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

async function listPermFiles(eventsDir: string): Promise<string[]> {
  if (!existsSync(eventsDir)) return [];
  return (await readdir(eventsDir)).filter((name) => name.includes("-perm-"));
}

async function startRawUnixServer(
  sockDir: string,
  sockName: string,
  onConnection: (socket: net.Socket, rawLine: string) => void,
  options: { dirMode?: number; sockMode?: number } = {},
): Promise<{ socketPath: string; close: () => Promise<void> }> {
  await mkdir(sockDir, { recursive: true, mode: 0o700 });
  await chmod(sockDir, options.dirMode ?? 0o700);
  const socketPath = join(sockDir, sockName);
  const activeSockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    activeSockets.add(socket);
    socket.on("close", () => activeSockets.delete(socket));
    socket.on("error", () => {});
    let buf = "";
    let handled = false;
    socket.on("data", (chunk) => {
      if (handled) return;
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        handled = true;
        onConnection(socket, buf.slice(0, nl));
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ path: socketPath }, () => {
      server.off("error", reject);
      resolve();
    });
  });
  await chmod(socketPath, options.sockMode ?? 0o600);
  return {
    socketPath,
    close: async () => {
      for (const s of activeSockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(socketPath, { force: true });
    },
  };
}

describe("installer markers, version gating, async<->sync migration, and uninstall", () => {
  it("exports expected constants and embeds HOOK_APPROVAL_DECISION_MARKER only when Claude sync decisions are enabled", () => {
    expect(HOOK_APPROVAL_DECISION_MARKER).toBe("paseo-mux hook supports permission decisions");
    expect(HOOK_DECISION_SOCKET_SUBDIR).toBe("hook");
    expect(HOOK_DECISION_SOCKET_NAME).toBe("s");
    expect(CLAUDE_PERMISSION_DECISION_MIN_VERSION).toBe("2.1.332");
    expect(CLAUDE_PERMISSION_DECISION_TIMEOUT_SEC).toBe(150);

    const claudeSyncScript = buildShellHookScript({
      agent: "claude",
      idFields: ["session_id"],
      pathFields: ["transcript_path"],
      permissionDecisions: true,
    });
    expect(claudeSyncScript).toContain(`# ${HOOK_EVENTS_MARKER}`);
    expect(claudeSyncScript).toContain(`# ${HOOK_APPROVAL_DECISION_MARKER}`);

    const claudeAsyncScript = buildShellHookScript({
      agent: "claude",
      idFields: ["session_id"],
      pathFields: ["transcript_path"],
    });
    expect(claudeAsyncScript).toContain(`# ${HOOK_EVENTS_MARKER}`);
    expect(claudeAsyncScript).not.toContain(HOOK_APPROVAL_DECISION_MARKER);

    const codexScript = buildShellHookScript({ agent: "codex", idFields: ["session_id"], pathFields: ["transcript_path"] });
    expect(codexScript).not.toContain(HOOK_APPROVAL_DECISION_MARKER);
    expect(
      buildShellHookScript({
        agent: "codex",
        idFields: ["session_id"],
        pathFields: ["transcript_path"],
        permissionDecisions: true,
      }),
    ).toBe(codexScript);

    const agyScript = buildShellHookScript({
      agent: "agy",
      idFields: ["conversationId"],
      pathFields: ["transcriptPath"],
      emitEmptyJson: true,
    });
    expect(agyScript).not.toContain(HOOK_APPROVAL_DECISION_MARKER);
    expect(
      buildShellHookScript({
        agent: "agy",
        idFields: ["conversationId"],
        pathFields: ["transcriptPath"],
        emitEmptyJson: true,
        permissionDecisions: true,
      }),
    ).toBe(agyScript);
  });

  it("gates PermissionRequest across <2.1.75 (fail-closed), 2.1.75..2.1.331 (async), and >=2.1.332 (sync timeout: 150)", () => {
    // Unknown & < 2.1.75 (including 2.1.75-beta.1): fail-closed to SessionStart only
    for (const rawVer of [null, "2.0.45", "2.1.74", "2.1.75-beta.1"]) {
      const sel = selectClaudeHookEvents(rawVer === null ? null : parseClaudeSemver(rawVer));
      expect(sel.registered.map((s) => s.eventKey)).toEqual(["SessionStart"]);
      expect(sel.skipped.find((s) => s.eventKey === "PermissionRequest")).toEqual({
        eventKey: "PermissionRequest",
        minVersion: "2.1.75",
      });
    }

    // 2.1.75 <= version < 2.1.332 (including 2.1.332-rc.1): PermissionRequest is async: true without timeout
    for (const rawVer of ["2.1.75", "2.1.78", "2.1.331", "2.1.332-rc.1"]) {
      const sel = selectClaudeHookEvents(parseClaudeSemver(rawVer));
      const perm = sel.registered.find((s) => s.eventKey === "PermissionRequest");
      expect(perm).toEqual({ eventKey: "PermissionRequest", async: true });
      expect(perm?.timeout).toBeUndefined();
    }

    // >= 2.1.332: PermissionRequest is synchronous with timeout: 150; all other lifecycle events stay async: true
    for (const rawVer of ["2.1.332", "2.1.335", "3.0.0"]) {
      const sel = selectClaudeHookEvents(parseClaudeSemver(rawVer));
      expect(sel.registered.find((s) => s.eventKey === "PermissionRequest")).toEqual({
        eventKey: "PermissionRequest",
        async: false,
        timeout: 150,
      });
      const others = sel.registered.filter((s) => s.eventKey !== "SessionStart" && s.eventKey !== "PermissionRequest");
      expect(others.length).toBeGreaterThanOrEqual(5);
      for (const spec of others) {
        expect(spec.async).toBe(true);
        expect(spec.timeout).toBeUndefined();
      }
    }
  });

  it("migrates PermissionRequest async->sync(timeout:150), downgrades sync->async, preserves foreign hooks/mode, refuses symlinks, and stays idempotent", async () => {
    const fakeHome = join(dir, "home");
    const claudeDir = join(fakeHome, ".claude");
    await mkdir(claudeDir, { recursive: true });
    const settingsPath = join(claudeDir, "settings.json");
    const hookFile = join(claudeDir, "hooks", HOOK_SCRIPT_NAME);

    // Seed pre-existing settings with foreign PermissionRequest hook and legacy managed async PermissionRequest entry
    const foreignBefore = { matcher: "Bash", hooks: [{ type: "command", command: "/usr/local/bin/user-perm-before.sh" }] };
    const foreignAfter = { hooks: [{ type: "command", command: "/usr/local/bin/user-perm-after.sh", timeout: 30 }] };
    await writeFile(
      settingsPath,
      `${JSON.stringify(
        {
          theme: "dark",
          hooks: {
            PermissionRequest: [
              foreignBefore,
              { hooks: [{ type: "command", command: hookFile, async: true }] },
              foreignAfter,
            ],
          },
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    await chmod(settingsPath, 0o600);

    // 1. Upgrade to 2.1.332 -> in-place migration deletes `async` and sets `timeout: 150`
    expect(runInstallTmuxHooks(["--optional"], {}, fakeHome, { claudeVersion: "2.1.332" })).toBe(0);
    expect((await stat(settingsPath)).mode & 0o777).toBe(0o600);
    const upgraded = JSON.parse(await readFile(settingsPath, "utf8")) as {
      hooks: Record<string, Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }>>;
    };
    expect(upgraded.hooks.PermissionRequest).toEqual([
      foreignBefore,
      { hooks: [{ type: "command", command: hookFile, timeout: 150 }] },
      foreignAfter,
    ]);
    expect(Object.hasOwn(upgraded.hooks.PermissionRequest![1]!.hooks[0]!, "async")).toBe(false);

    // 2. Re-run at 2.1.332 is strictly idempotent ("unchanged")
    expect(
      upsertClaudeLikeHookConfig(settingsPath, hookFile, selectClaudeHookEvents(parseClaudeSemver("2.1.332")).registered, false),
    ).toBe("unchanged");

    // 3. Downgrade to 2.1.331 -> restores `async: true` and deletes `timeout`
    expect(runInstallTmuxHooks(["--optional"], {}, fakeHome, { claudeVersion: "2.1.331" })).toBe(0);
    const downgraded = JSON.parse(await readFile(settingsPath, "utf8")) as typeof upgraded;
    expect(downgraded.hooks.PermissionRequest).toEqual([
      foreignBefore,
      { hooks: [{ type: "command", command: hookFile, async: true }] },
      foreignAfter,
    ]);
    expect(Object.hasOwn(downgraded.hooks.PermissionRequest![1]!.hooks[0]!, "timeout")).toBe(false);
    expect((await stat(settingsPath)).mode & 0o777).toBe(0o600);

    // 4. Re-run at 2.1.331 is strictly idempotent ("unchanged")
    expect(
      upsertClaudeLikeHookConfig(settingsPath, hookFile, selectClaudeHookEvents(parseClaudeSemver("2.1.331")).registered, false),
    ).toBe("unchanged");

    // 5. Unknown claude --version (empty PATH) fails closed to SessionStart only on fresh settings
    const freshHome = join(dir, "fresh-home");
    const freshClaudeDir = join(freshHome, ".claude");
    await mkdir(freshClaudeDir, { recursive: true });
    expect(runInstallTmuxHooks(["--optional"], { PATH: "" }, freshHome)).toBe(0);
    const freshSettings = JSON.parse(await readFile(join(freshClaudeDir, "settings.json"), "utf8")) as {
      hooks: Record<string, unknown>;
    };
    expect(Object.keys(freshSettings.hooks)).toEqual(["SessionStart"]);

    // 6. Refuses symlinks without modifying the target
    const targetFile = join(dir, "real-settings.json");
    const targetBody = `${JSON.stringify({ theme: "light" }, null, 2)}\n`;
    await writeFile(targetFile, targetBody);
    const symlinkPath = join(dir, "link-settings.json");
    await symlink(targetFile, symlinkPath);
    expect(
      upsertClaudeLikeHookConfig(symlinkPath, hookFile, [{ eventKey: "PermissionRequest", async: false, timeout: 150 }], false),
    ).toBe("skipped-symlink");
    expect((await lstat(symlinkPath)).isSymbolicLink()).toBe(true);
    expect(await readFile(targetFile, "utf8")).toBe(targetBody);
  });

  it("--uninstall removes both old async and new sync PermissionRequest entries and cleans primary + /tmp fallback hook sockets", async () => {
    const fakeHome = join(dir, "home-uninstall");
    const claudeDir = join(fakeHome, ".claude");
    await mkdir(claudeDir, { recursive: true });
    const settingsPath = join(claudeDir, "settings.json");
    const foreignPerm = { hooks: [{ type: "command", command: "/usr/local/bin/user-perm.sh" }] };
    await writeFile(
      settingsPath,
      `${JSON.stringify({ theme: "dark", hooks: { PermissionRequest: [foreignPerm] } }, null, 2)}\n`,
      { mode: 0o600 },
    );
    await chmod(settingsPath, 0o600);

    // Install sync (>= 2.1.332), then also verify uninstall cleans an async entry in a second cycle
    for (const ver of ["2.1.332", "2.1.331"]) {
      expect(runInstallTmuxHooks(["--optional"], {}, fakeHome, { claudeVersion: ver })).toBe(0);

      // Bind real Unix sockets at both primary `<stateBase>/hook/s` and deterministic `/tmp/pmx-hk-<uid>-<hash8>/s`
      const stateBase = join(fakeHome, ".local", "state", "paseo-mux");
      const primaryDir = join(stateBase, HOOK_DECISION_SOCKET_SUBDIR);
      const fallbackDir = computeHookSocketFallbackDir(stateBase, process.getuid?.());
      extraCleanupPaths.push(fallbackDir);
      const rawPrimary = await startRawUnixServer(primaryDir, HOOK_DECISION_SOCKET_NAME, () => {});
      const rawFallback = await startRawUnixServer(fallbackDir, HOOK_DECISION_SOCKET_NAME, () => {});

      expect(existsSync(rawPrimary.socketPath)).toBe(true);
      expect(existsSync(rawFallback.socketPath)).toBe(true);

      expect(runInstallTmuxHooks(["--uninstall"], {}, fakeHome)).toBe(0);

      // Foreign PermissionRequest preserved; managed entries (both sync and async) removed
      const restored = JSON.parse(await readFile(settingsPath, "utf8")) as {
        theme: string;
        hooks: Record<string, unknown>;
      };
      expect(restored).toEqual({ theme: "dark", hooks: { PermissionRequest: [foreignPerm] } });
      expect(existsSync(rawPrimary.socketPath)).toBe(false);
      expect(existsSync(primaryDir)).toBe(false);
      expect(existsSync(rawFallback.socketPath)).toBe(false);
      expect(existsSync(fallbackDir)).toBe(false);

      await rawPrimary.close().catch(() => {});
      await rawFallback.close().catch(() => {});
    }
  });
});

describe("real generated Python hook client against real HookDecisionServer", () => {
  it("handles allow, deny (with/without message & interrupt), cancelled, fallback, server stop, wait env, and non-decision scripts", async () => {
    const scriptPath = await writeClaudeHookScript(dir);
    const eventsDir = join(dir, "tmux-events");
    const sockPath = join(dir, "hook", HOOK_DECISION_SOCKET_NAME);
    const receivedRequests: HookWireRequest[] = [];
    let nextHandler: (req: HookWireRequest, conn: HookDecisionConnection) => Promise<void> | void = () => {};

    const server = new HookDecisionServer({
      socketPath: sockPath,
      onRequest: (req, conn) => {
        receivedRequests.push(req);
        return nextHandler(req, conn);
      },
    });
    const started = await server.start();
    expect(started.ok).toBe(true);

    const baseEnv = {
      HOME: dir,
      TMUX_PANE: "%7",
      HC_TERMINAL_ID: "t6",
      REX_BLOCK: "block:blk-1",
      PASEO_MUX_TMUX_EVENTS_DIR: eventsDir,
      PASEO_MUX_HC_EVENTS_DIR: join(dir, "hc-events"),
      PASEO_MUX_REX_EVENTS_DIR: join(dir, "rex-events"),
      PASEO_MUX_HOOK_SOCKET: sockPath,
    };

    try {
      // 1. ALLOW: exact hookSpecificOutput (no updatedPermissions, no updatedInput), no perm file, full wire payload verified
      nextHandler = async (_req, conn) => {
        await conn.send({ action: "allow", requestId: "hook-approval:allow-1" });
      };
      const allowRes = await runHookScript(
        scriptPath,
        JSON.stringify({
          hook_event_name: "PermissionRequest",
          session_id: SESSION_A,
          agent_id: "sub-99",
          agent_type: "code-reviewer",
          tool_name: "Bash",
          tool_input: { command: "git status" },
        }),
        { ...baseEnv, PASEO_MUX_HOOK_WAIT_MS: "2500" },
      );
      expect(allowRes.code).toBe(0);
      expect(allowRes.stderr).toBe("");
      const allowJson = JSON.parse(allowRes.stdout) as {
        hookSpecificOutput: { hookEventName: string; decision: Record<string, unknown> };
      };
      expect(allowJson).toEqual({
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: { behavior: "allow" },
        },
      });
      expect(allowJson.hookSpecificOutput.decision).not.toHaveProperty("updatedPermissions");
      expect(allowJson.hookSpecificOutput.decision).not.toHaveProperty("updatedInput");
      expect(await listPermFiles(eventsDir)).toEqual([]);

      const req0 = receivedRequests[0]!;
      expect(req0).toMatchObject({
        v: 1,
        agent: "claude",
        event: "PermissionRequest",
        pane: { tmux: "%7", hc: "t6", rex: "block:blk-1" },
        sessionId: SESSION_A,
        agentId: "sub-99",
        agentType: "code-reviewer",
        toolName: "Bash",
        toolInput: { command: "git status" },
        toolInputTruncated: false,
        maxWaitMs: 2500,
      });
      expect(req0.nonce).toMatch(/^[0-9a-f]{16}$/);
      expect(typeof req0.ts).toBe("number");
      expect(typeof req0.pid).toBe("number");
      expect(req0.ancestors).toContain(process.pid);

      // 2. DENY with message (no interrupt)
      nextHandler = async (_req, conn) => {
        await conn.send({ action: "deny", requestId: "hook-approval:deny-1", message: "Denied by user in Paseo." });
      };
      const denyMsgRes = await runHookScript(
        scriptPath,
        JSON.stringify({
          hook_event_name: "PermissionRequest",
          session_id: SESSION_A,
          tool_name: "Bash",
          tool_input: { command: "rm -rf /tmp/x" },
        }),
        { ...baseEnv, PASEO_MUX_HOOK_WAIT_MS: "invalid-value" },
      );
      expect(denyMsgRes.code).toBe(0);
      expect(denyMsgRes.stderr).toBe("");
      expect(JSON.parse(denyMsgRes.stdout)).toEqual({
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: { behavior: "deny", message: "Denied by user in Paseo." },
        },
      });
      expect(receivedRequests[1]?.maxWaitMs).toBe(120000);
      expect(await listPermFiles(eventsDir)).toEqual([]);

      // 3. DENY without message (empty/undefined message omitted) and interrupt: false omitted
      nextHandler = async (_req, conn) => {
        await conn.send({ action: "deny", requestId: "hook-approval:deny-2", message: "", interrupt: false });
      };
      const denyPlainRes = await runHookScript(
        scriptPath,
        JSON.stringify({
          hook_event_name: "PermissionRequest",
          session_id: SESSION_A,
          tool_name: "Edit",
          tool_input: { file_path: "a.ts" },
        }),
        { ...baseEnv, PASEO_MUX_HOOK_WAIT_MS: "50" }, // below 100ms floor -> defaults to 120000
      );
      expect(denyPlainRes.code).toBe(0);
      expect(denyPlainRes.stderr).toBe("");
      const denyPlainJson = JSON.parse(denyPlainRes.stdout) as {
        hookSpecificOutput: { hookEventName: string; decision: Record<string, unknown> };
      };
      expect(denyPlainJson).toEqual({
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: { behavior: "deny" },
        },
      });
      expect(Object.hasOwn(denyPlainJson.hookSpecificOutput.decision, "message")).toBe(false);
      expect(Object.hasOwn(denyPlainJson.hookSpecificOutput.decision, "interrupt")).toBe(false);
      expect(receivedRequests[2]?.maxWaitMs).toBe(120000);
      expect(await listPermFiles(eventsDir)).toEqual([]);

      // 4. DENY with interrupt: true
      nextHandler = async (_req, conn) => {
        await conn.send({
          action: "deny",
          requestId: "hook-approval:deny-3",
          message: "Stopped by user in Paseo.",
          interrupt: true,
        });
      };
      const denyInterruptRes = await runHookScript(
        scriptPath,
        JSON.stringify({
          hook_event_name: "PermissionRequest",
          session_id: SESSION_A,
          tool_name: "Write",
          tool_input: { file_path: "b.ts", content: "hi" },
        }),
        baseEnv,
      );
      expect(denyInterruptRes.code).toBe(0);
      expect(denyInterruptRes.stderr).toBe("");
      expect(JSON.parse(denyInterruptRes.stdout)).toEqual({
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: { behavior: "deny", message: "Stopped by user in Paseo.", interrupt: true },
        },
      });
      expect(await listPermFiles(eventsDir)).toEqual([]);

      // 5. CANCELLED: exit 0, empty stdout & stderr, writes NO perm file
      nextHandler = async (_req, conn) => {
        await conn.send({ action: "cancelled", reason: "resolved_in_terminal" });
      };
      const cancelRes = await runHookScript(
        scriptPath,
        JSON.stringify({
          hook_event_name: "PermissionRequest",
          session_id: SESSION_A,
          tool_name: "NotebookEdit",
          tool_input: { notebook_path: "n.ipynb" },
        }),
        baseEnv,
      );
      expect(cancelRes).toEqual({ stdout: "", stderr: "", code: 0 });
      expect(await listPermFiles(eventsDir)).toEqual([]);

      // 6. FALLBACK: exit 0, empty stdout & stderr, writes legacy perm file (mode 0600)
      nextHandler = async (_req, conn) => {
        await conn.send({ action: "fallback", reason: "no_active_viewer" });
      };
      const fallbackRes = await runHookScript(
        scriptPath,
        JSON.stringify({
          hook_event_name: "PermissionRequest",
          session_id: SESSION_A,
          tool_name: "Bash",
          tool_input: { command: "echo fallback" },
        }),
        baseEnv,
      );
      expect(fallbackRes).toEqual({ stdout: "", stderr: "", code: 0 });
      const permsAfterFallback = await listPermFiles(eventsDir);
      expect(permsAfterFallback).toHaveLength(1);
      expect((await stat(join(eventsDir, permsAfterFallback[0]!))).mode & 0o777).toBe(0o600);
      const fallbackRec = JSON.parse(await readFile(join(eventsDir, permsAfterFallback[0]!), "utf8")) as Record<string, unknown>;
      expect(fallbackRec).toMatchObject({ event: "PermissionRequest", toolName: "Bash", toolInput: { command: "echo fallback" } });

      // 7. Server stop() mid-wait sends fallback/server_stopping -> hook exits 0 silently and writes perm file
      let releaseConn!: () => void;
      const connArrived = new Promise<void>((resolve) => {
        releaseConn = resolve;
      });
      nextHandler = () => {
        releaseConn();
        // Hold open until server.stop()
      };
      const midWaitPromise = runHookScript(
        scriptPath,
        JSON.stringify({
          hook_event_name: "PermissionRequest",
          session_id: SESSION_A,
          tool_name: "Bash",
          tool_input: { command: "echo mid-stop" },
        }),
        baseEnv,
      );
      await connArrived;
      await server.stop();
      const midWaitRes = await midWaitPromise;
      expect(midWaitRes).toEqual({ stdout: "", stderr: "", code: 0 });
      expect(await listPermFiles(eventsDir)).toHaveLength(2);

      // 8. Non-decision scripts: agy still emits `{}\n` on stdout
      const agyScriptPath = join(dir, "agy-hook.sh");
      await writeFile(
        agyScriptPath,
        buildShellHookScript({
          agent: "agy",
          idFields: ["conversationId"],
          pathFields: ["transcriptPath"],
          emitEmptyJson: true,
        }),
        { mode: 0o755 },
      );
      const agyRes = await runHookScript(
        agyScriptPath,
        JSON.stringify({ conversationId: "conv-123" }),
        { HOME: dir, TMUX_PANE: "%7", PASEO_MUX_TMUX_STATE_DIR: join(dir, "agy-state") },
      );
      expect(agyRes).toEqual({ stdout: "{}\n", stderr: "", code: 0 });
    } finally {
      await server.stop();
    }
  });

  it("enforces exact v1 tool allowlist (Bash, Edit, Write, NotebookEdit) and bypasses all other tools/mcp_skill/truncated input without connecting", async () => {
    const scriptPath = await writeClaudeHookScript(dir);
    const eventsDir = join(dir, "tmux-events");
    const sockPath = join(dir, "hook", HOOK_DECISION_SOCKET_NAME);
    const connectedTools: string[] = [];

    const server = new HookDecisionServer({
      socketPath: sockPath,
      onRequest: async (req, conn) => {
        connectedTools.push(req.toolName ?? "<missing>");
        await conn.send({ action: "allow", requestId: `hook-approval:${req.toolName}` });
      },
    });
    const started = await server.start();
    expect(started.ok).toBe(true);

    const env = {
      HOME: dir,
      TMUX_PANE: "%7",
      PASEO_MUX_TMUX_EVENTS_DIR: eventsDir,
      PASEO_MUX_HOOK_SOCKET: sockPath,
    };

    try {
      // Eligible tools connect and get allow
      for (const tool of ["Bash", "Edit", "Write", "NotebookEdit"]) {
        const res = await runHookScript(
          scriptPath,
          JSON.stringify({
            hook_event_name: "PermissionRequest",
            session_id: SESSION_A,
            tool_name: tool,
            tool_input: { x: 1 },
          }),
          env,
        );
        expect(res.code).toBe(0);
        expect(res.stderr).toBe("");
        expect(JSON.parse(res.stdout)).toEqual({
          hookSpecificOutput: {
            hookEventName: "PermissionRequest",
            decision: { behavior: "allow" },
          },
        });
      }
      expect(connectedTools).toEqual(["Bash", "Edit", "Write", "NotebookEdit"]);
      expect(await listPermFiles(eventsDir)).toEqual([]);

      // Bypassed tools NEVER connect to socket, exit 0, empty stdout/stderr, and write fallback perm file
      const bypassedCases: Array<{ label: string; payload: Record<string, unknown> }> = [
        { label: "Read", payload: { tool_name: "Read", tool_input: { file_path: "a.ts" } } },
        { label: "Glob", payload: { tool_name: "Glob", tool_input: { pattern: "*.ts" } } },
        { label: "Grep", payload: { tool_name: "Grep", tool_input: { pattern: "foo" } } },
        { label: "WebFetch", payload: { tool_name: "WebFetch", tool_input: { url: "https://example.com" } } },
        { label: "WebSearch", payload: { tool_name: "WebSearch", tool_input: { query: "test" } } },
        { label: "AskUserQuestion", payload: { tool_name: "AskUserQuestion", tool_input: { question: "hi?" } } },
        { label: "ExitPlanMode", payload: { tool_name: "ExitPlanMode", tool_input: {} } },
        { label: "EnterPlanMode", payload: { tool_name: "EnterPlanMode", tool_input: {} } },
        { label: "EnterWorktree", payload: { tool_name: "EnterWorktree", tool_input: {} } },
        { label: "ExitWorktree", payload: { tool_name: "ExitWorktree", tool_input: {} } },
        { label: "mcp tool", payload: { tool_name: "mcp__github__list_issues", tool_input: {} } },
        { label: "missing tool_name", payload: { tool_input: { command: "echo 1" } } },
        { label: "empty tool_name", payload: { tool_name: "   ", tool_input: { command: "echo 1" } } },
        { label: "mcp_skill on Bash", payload: { tool_name: "Bash", tool_kind: "mcp_skill", tool_input: { command: "echo 1" } } },
        { label: "oversized tool_input > 8 KiB", payload: { tool_name: "Bash", tool_input: { command: "x".repeat(9000) } } },
      ];

      connectedTools.length = 0;
      for (let i = 0; i < bypassedCases.length; i++) {
        const c = bypassedCases[i]!;
        const res = await runHookScript(
          scriptPath,
          JSON.stringify({
            hook_event_name: "PermissionRequest",
            session_id: SESSION_A,
            ...c.payload,
          }),
          env,
        );
        expect(res, `bypassed case ${c.label}`).toEqual({ stdout: "", stderr: "", code: 0 });
        expect(connectedTools, `case ${c.label} must not connect`).toEqual([]);
        expect(await listPermFiles(eventsDir), `case ${c.label} must write fallback perm`).toHaveLength(i + 1);
      }
    } finally {
      await server.stop();
    }
  });
});

describe("fail-closed fault injection on Unix socket client", () => {
  it("exits 0 with empty stdout/stderr and writes fallback perm file on every filesystem & protocol fault", async () => {
    const scriptPath = await writeClaudeHookScript(dir);
    const bashPayload = JSON.stringify({
      hook_event_name: "PermissionRequest",
      session_id: SESSION_A,
      tool_name: "Bash",
      tool_input: { command: "echo fault-test" },
    });

    const runCase = async (name: string, sockPath: string) => {
      const eventsDir = join(dir, `ev-${name}`);
      const res = await runHookScript(scriptPath, bashPayload, {
        HOME: dir,
        TMUX_PANE: "%7",
        PASEO_MUX_TMUX_EVENTS_DIR: eventsDir,
        PASEO_MUX_HOOK_SOCKET: sockPath,
      });
      expect(res, `fault ${name}`).toEqual({ stdout: "", stderr: "", code: 0 });
      expect(await listPermFiles(eventsDir), `fault ${name} must write perm`).toHaveLength(1);
    };

    // 1. Missing socket (ENOENT)
    await runCase("enoent", join(dir, "missing", "s"));

    // 2. Stale socket (ECONNREFUSED) — bind via python and close without unlink
    const staleDir = join(dir, "stale");
    await mkdir(staleDir, { mode: 0o700 });
    await chmod(staleDir, 0o700);
    const staleSock = join(staleDir, "s");
    await new Promise<void>((resolve, reject) => {
      execFile(
        "python3",
        ["-c", `import os, socket; s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); s.bind(${JSON.stringify(staleSock)}); os.chmod(${JSON.stringify(staleSock)}, 0o600); s.close()`],
        (err) => (err ? reject(err) : resolve()),
      );
    });
    await runCase("econnrefused", staleSock);

    // 3. Wrong socket permissions (0644)
    let connected = 0;
    const badSockMode = await startRawUnixServer(
      join(dir, "bad-sock-mode"),
      "s",
      (sock, line) => {
        connected++;
        const parsed = JSON.parse(line) as { nonce: string };
        sock.end(`${JSON.stringify({ v: 1, nonce: parsed.nonce, action: "allow", requestId: "r1" })}\n`);
      },
      { dirMode: 0o700, sockMode: 0o644 },
    );
    try {
      await runCase("sock-0644", badSockMode.socketPath);
      expect(connected).toBe(0);
    } finally {
      await badSockMode.close();
    }

    // 4. Wrong parent dir permissions (0755)
    connected = 0;
    const badDirMode = await startRawUnixServer(
      join(dir, "bad-dir-mode"),
      "s",
      (sock, line) => {
        connected++;
        const parsed = JSON.parse(line) as { nonce: string };
        sock.end(`${JSON.stringify({ v: 1, nonce: parsed.nonce, action: "allow", requestId: "r1" })}\n`);
      },
      { dirMode: 0o755, sockMode: 0o600 },
    );
    try {
      await runCase("dir-0755", badDirMode.socketPath);
      expect(connected).toBe(0);
    } finally {
      await badDirMode.close();
    }

    // 5. Symlinked socket & symlinked parent directory
    connected = 0;
    const realForSym = await startRawUnixServer(
      join(dir, "real-sym"),
      "s",
      (sock, line) => {
        connected++;
        const parsed = JSON.parse(line) as { nonce: string };
        sock.end(`${JSON.stringify({ v: 1, nonce: parsed.nonce, action: "allow", requestId: "r1" })}\n`);
      },
      { dirMode: 0o700, sockMode: 0o600 },
    );
    try {
      const symSockDir = join(dir, "sym-sock-dir");
      await mkdir(symSockDir, { mode: 0o700 });
      await chmod(symSockDir, 0o700);
      const symSockPath = join(symSockDir, "s");
      await symlink(realForSym.socketPath, symSockPath);
      await runCase("symlink-socket", symSockPath);

      const symParentPath = join(dir, "sym-parent");
      await symlink(join(dir, "real-sym"), symParentPath);
      await runCase("symlink-dir", join(symParentPath, "s"));
      expect(connected).toBe(0);
    } finally {
      await realForSym.close();
    }

    // 6-13. Protocol fault injections via raw Unix socket server
    const protocolFaults: Array<{ name: string; respond: (socket: net.Socket, nonce: string) => void }> = [
      { name: "malformed-json", respond: (s) => s.end("{not-json\n") },
      { name: "wrong-v-2", respond: (s, n) => s.end(`${JSON.stringify({ v: 2, nonce: n, action: "allow", requestId: "r1" })}\n`) },
      { name: "wrong-v-bool", respond: (s, n) => s.end(`${JSON.stringify({ v: true, nonce: n, action: "allow", requestId: "r1" })}\n`) },
      { name: "wrong-nonce", respond: (s) => s.end(`${JSON.stringify({ v: 1, nonce: "0000000000000000", action: "allow", requestId: "r1" })}\n`) },
      { name: "unknown-action", respond: (s, n) => s.end(`${JSON.stringify({ v: 1, nonce: n, action: "approve", requestId: "r1" })}\n`) },
      { name: "allow-no-request-id", respond: (s, n) => s.end(`${JSON.stringify({ v: 1, nonce: n, action: "allow" })}\n`) },
      { name: "deny-empty-request-id", respond: (s, n) => s.end(`${JSON.stringify({ v: 1, nonce: n, action: "deny", requestId: "   " })}\n`) },
      { name: "abrupt-eof", respond: (s) => s.destroy() },
      {
        name: "oversized-response",
        respond: (s, n) =>
          s.end(`${JSON.stringify({ v: 1, nonce: n, action: "deny", requestId: "r1", message: "x".repeat(9000) })}\n`),
      },
      {
        name: "oversized-no-newline",
        respond: (s) => {
          s.write("a".repeat(9000));
          s.end();
        },
      },
    ];

    for (const fault of protocolFaults) {
      const raw = await startRawUnixServer(join(dir, `raw-${fault.name}`), "s", (sock, line) => {
        const parsed = JSON.parse(line) as { nonce: string };
        fault.respond(sock, parsed.nonce);
      });
      try {
        await runCase(fault.name, raw.socketPath);
      } finally {
        await raw.close();
      }
    }
  });

  it("enforces bounded read timeout (maxWaitMs + 5s) when server hangs silently", async () => {
    const scriptPath = await writeClaudeHookScript(dir);
    const eventsDir = join(dir, "ev-timeout");
    const raw = await startRawUnixServer(join(dir, "raw-hang"), "s", () => {
      // Intentionally never reply to trigger the Python read deadline
    });

    const t0 = Date.now();
    try {
      const res = await runHookScript(
        scriptPath,
        JSON.stringify({
          hook_event_name: "PermissionRequest",
          session_id: SESSION_A,
          tool_name: "Bash",
          tool_input: { command: "echo slow-hang" },
        }),
        {
          HOME: dir,
          TMUX_PANE: "%7",
          PASEO_MUX_TMUX_EVENTS_DIR: eventsDir,
          PASEO_MUX_HOOK_SOCKET: raw.socketPath,
          PASEO_MUX_HOOK_WAIT_MS: "100", // deadline = 0.1 + 5.0 = 5.1s
        },
      );
      const elapsedMs = Date.now() - t0;
      expect(res).toEqual({ stdout: "", stderr: "", code: 0 });
      expect(elapsedMs).toBeGreaterThanOrEqual(4_800);
      expect(elapsedMs).toBeLessThan(12_000);
      expect(await listPermFiles(eventsDir)).toHaveLength(1);
    } finally {
      await raw.close();
    }
  }, 15_000);
});

describe("socket path parity between Python hook script and resolveHookSocketPath", () => {
  it("matches primary <stateBase>/hook/s, long XDG_STATE_HOME /tmp/pmx-hk-<uid>-<hash8>/s fallback, macOS /tmp canonicalization, ~/relative overrides, and >100-byte override fail-closed", async () => {
    const scriptPath = await writeClaudeHookScript(dir);
    const bashPayload = JSON.stringify({
      hook_event_name: "PermissionRequest",
      session_id: SESSION_A,
      tool_name: "Bash",
      tool_input: { command: "echo path-parity" },
    });

    // 1. Primary path (default XDG_STATE_HOME under short HOME, no PASEO_MUX_HOOK_SOCKET override)
    const primaryHome = join(dir, "h1");
    await mkdir(primaryHome, { recursive: true });
    const primaryResolved = resolveHookSocketPath({ env: {}, home: primaryHome });
    expect(primaryResolved.ok).toBe(true);
    if (!primaryResolved.ok) throw new Error(primaryResolved.message);
    expect(primaryResolved.source).toBe("primary");

    const primaryServer = new HookDecisionServer({
      env: {},
      home: primaryHome,
      onRequest: async (_req, conn) => conn.send({ action: "allow", requestId: "hook-approval:primary" }),
    });
    const primaryStarted = await primaryServer.start();
    expect(primaryStarted.ok).toBe(true);
    try {
      const res = await runHookScript(scriptPath, bashPayload, {
        HOME: primaryHome,
        TMUX_PANE: "%7",
        PASEO_MUX_TMUX_EVENTS_DIR: join(dir, "ev-primary"),
      });
      expect(res.code).toBe(0);
      expect(res.stderr).toBe("");
      expect(JSON.parse(res.stdout)).toEqual({
        hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
      });
    } finally {
      await primaryServer.stop();
    }

    // 2. Long XDG_STATE_HOME under `/tmp/...` (> 100 UTF-8 bytes) -> deterministic `/tmp/pmx-hk-<uid>-<hash8>/s` fallback
    // Also exercises macOS `/tmp` -> `/private/tmp` deepest-existing-ancestor canonicalization before `stateBase` exists!
    const longNonExistentXdg = join("/tmp", `pmx-long-${"a".repeat(95)}`, "nested-state");
    const fallbackResolved = resolveHookSocketPath({ env: { XDG_STATE_HOME: longNonExistentXdg }, home: primaryHome });
    expect(fallbackResolved.ok).toBe(true);
    if (!fallbackResolved.ok) throw new Error(fallbackResolved.message);
    expect(fallbackResolved.source).toBe("fallback");
    expect(fallbackResolved.socketPath).toMatch(/^\/tmp\/pmx-hk-\d+-[0-9a-f]{8}\/s$/);
    extraCleanupPaths.push(fallbackResolved.socketDir);

    // Bind directly on `fallbackResolved.socketPath` WITHOUT creating `longNonExistentXdg` so Python must match
    // deepest-existing-ancestor realpath (`/tmp` -> `/private/tmp`) on a non-existent `stateBase`!
    const fallbackServer = new HookDecisionServer({
      socketPath: fallbackResolved.socketPath,
      onRequest: async (_req, conn) => conn.send({ action: "allow", requestId: "hook-approval:fallback" }),
    });
    const fallbackStarted = await fallbackServer.start();
    expect(fallbackStarted.ok).toBe(true);
    try {
      const res = await runHookScript(scriptPath, bashPayload, {
        HOME: primaryHome,
        XDG_STATE_HOME: longNonExistentXdg,
        TMUX_PANE: "%7",
        PASEO_MUX_TMUX_EVENTS_DIR: join(dir, "ev-fallback-path"),
      });
      expect(res.code).toBe(0);
      expect(res.stderr).toBe("");
      expect(JSON.parse(res.stdout)).toEqual({
        hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
      });
    } finally {
      await fallbackServer.stop();
    }

    // 3. `PASEO_MUX_HOOK_SOCKET` with `~/...` and relative path resolves against HOME
    const overrideHome = join(dir, "h2");
    await mkdir(overrideHome, { recursive: true });
    const tildeResolved = resolveHookSocketPath({ env: { PASEO_MUX_HOOK_SOCKET: "~/hk/s" }, home: overrideHome });
    expect(tildeResolved.ok).toBe(true);
    if (!tildeResolved.ok) throw new Error(tildeResolved.message);
    expect(tildeResolved.socketPath).toBe(join(overrideHome, "hk", "s"));

    const tildeServer = new HookDecisionServer({
      env: { PASEO_MUX_HOOK_SOCKET: "~/hk/s" },
      home: overrideHome,
      onRequest: async (_req, conn) => conn.send({ action: "allow", requestId: "hook-approval:tilde" }),
    });
    expect((await tildeServer.start()).ok).toBe(true);
    try {
      for (const overrideVal of ["~/hk/s", "hk/s"]) {
        const res = await runHookScript(scriptPath, bashPayload, {
          HOME: overrideHome,
          TMUX_PANE: "%7",
          PASEO_MUX_HOOK_SOCKET: overrideVal,
          PASEO_MUX_TMUX_EVENTS_DIR: join(dir, "ev-override"),
        });
        expect(res.code).toBe(0);
        expect(res.stderr).toBe("");
        expect(JSON.parse(res.stdout)).toEqual({
          hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
        });
      }
    } finally {
      await tildeServer.stop();
    }

    // 4. `PASEO_MUX_HOOK_SOCKET` > 100 UTF-8 bytes fails closed (writes fallback perm file, exits 0, empty stdout/stderr)
    const tooLongOverride = join("/tmp", "z".repeat(MAX_UNIX_SOCKET_PATH_BYTES + 10), "s");
    expect(resolveHookSocketPath({ env: { PASEO_MUX_HOOK_SOCKET: tooLongOverride }, home: primaryHome }).ok).toBe(false);
    const evTooLong = join(dir, "ev-too-long");
    const tooLongRes = await runHookScript(scriptPath, bashPayload, {
      HOME: primaryHome,
      TMUX_PANE: "%7",
      PASEO_MUX_HOOK_SOCKET: tooLongOverride,
      PASEO_MUX_TMUX_EVENTS_DIR: evTooLong,
    });
    expect(tooLongRes).toEqual({ stdout: "", stderr: "", code: 0 });
    expect(await listPermFiles(evTooLong)).toHaveLength(1);
  });
});

describe("agy hooks schema migration and agy/codex Phase 0 guards", () => {
  it("writes valid agy SessionStart/PreInvocation schema, migrates legacy format idempotently, preserves foreign hooks/mode, refuses symlinks, and uninstalls both formats", async () => {
    const fakeHome = join(dir, "agy-home");
    const agyDir = join(fakeHome, ".gemini", "config");
    await mkdir(agyDir, { recursive: true });
    const hooksJsonPath = join(agyDir, "hooks.json");
    const hookFile = join(agyDir, "hooks", HOOK_SCRIPT_NAME);

    // Seed legacy broken agy format alongside a foreign user hook, with 0600 permissions
    const legacyConfig = {
      "user-custom-hook": {
        SessionStart: [{ type: "command", command: "/usr/local/bin/user-agy.sh", timeout: 10 }],
      },
      "paseo-mux-tmux": {
        event: "PreInvocation",
        command: hookFile,
      },
    };
    await writeFile(hooksJsonPath, `${JSON.stringify(legacyConfig, null, 2)}\n`, { mode: 0o600 });
    await chmod(hooksJsonPath, 0o600);

    // Re-install replaces legacy format with valid agy flat handler arrays
    expect(runInstallTmuxHooks(["--optional"], {}, fakeHome, { claudeVersion: null })).toBe(0);
    expect((await stat(hooksJsonPath)).mode & 0o777).toBe(0o600);
    const migrated = JSON.parse(await readFile(hooksJsonPath, "utf8")) as Record<string, unknown>;
    expect(migrated["user-custom-hook"]).toEqual(legacyConfig["user-custom-hook"]);
    expect(migrated["paseo-mux-tmux"]).toEqual({
      SessionStart: [{ type: "command", command: hookFile, timeout: AGY_HOOK_TIMEOUT_SEC }],
      PreInvocation: [{ type: "command", command: hookFile, timeout: AGY_HOOK_TIMEOUT_SEC }],
    });
    expect(AGY_HOOK_TIMEOUT_SEC).toBe(5);

    // Strictly idempotent on re-run
    expect(upsertAgyHookConfig(hooksJsonPath, hookFile, false)).toBe("unchanged");
    // Dry-run on legacy format reports updated without touching disk
    const dryPath = join(dir, "agy-dry-hooks.json");
    await writeFile(dryPath, `${JSON.stringify({ "paseo-mux-tmux": { event: "PreInvocation", command: hookFile } })}\n`);
    expect(upsertAgyHookConfig(dryPath, hookFile, true)).toBe("updated");
    expect(JSON.parse(await readFile(dryPath, "utf8"))).toEqual({
      "paseo-mux-tmux": { event: "PreInvocation", command: hookFile },
    });

    // Symlinked hooks.json is refused
    const symlinkReal = join(dir, "real-agy-hooks.json");
    const symlinkPath = join(dir, "link-agy-hooks.json");
    await writeFile(symlinkReal, "{}\n");
    await symlink(symlinkReal, symlinkPath);
    expect(upsertAgyHookConfig(symlinkPath, hookFile, false)).toBe("skipped-symlink");
    expect(await readFile(symlinkReal, "utf8")).toBe("{}\n");

    // Uninstall removes migrated format while preserving foreign hook and file mode
    expect(runInstallTmuxHooks(["--uninstall"], {}, fakeHome)).toBe(0);
    expect((await stat(hooksJsonPath)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(hooksJsonPath, "utf8"))).toEqual({
      "user-custom-hook": legacyConfig["user-custom-hook"],
    });
    expect(existsSync(hookFile)).toBe(false);

    // Uninstall also removes legacy broken format cleanly (deleting hooks.json when empty)
    await writeFile(
      hooksJsonPath,
      `${JSON.stringify({ "paseo-mux-tmux": { event: "PreInvocation", command: hookFile } }, null, 2)}\n`,
    );
    expect(runInstallTmuxHooks(["--uninstall"], {}, fakeHome)).toBe(0);
    expect(existsSync(hooksJsonPath)).toBe(false);
  });

  it("enforces agy subagent guard (rootConversationId !== conversationId) and PreInvocation invocationNum > 0 fast-exit before parent_chain", async () => {
    const agyScript = buildShellHookScript({
      agent: "agy",
      idFields: ["conversationId", "conversation_id"],
      pathFields: ["transcriptPath", "transcript_path"],
      emitEmptyJson: true,
    });
    const scriptPath = join(dir, "agy-hook.sh");
    await writeFile(scriptPath, agyScript, { mode: 0o755 });
    await chmod(scriptPath, 0o755);

    // Both agy guards MUST appear strictly before parent_chain invocation in the Python block
    const rootGuardIdx = agyScript.indexOf("rootConversationId");
    const invGuardIdx = agyScript.indexOf("invocationNum");
    const parentChainCallIdx = agyScript.indexOf("ancestors, ancestor_cmds = parent_chain(");
    expect(rootGuardIdx).toBeGreaterThan(-1);
    expect(invGuardIdx).toBeGreaterThan(-1);
    expect(parentChainCallIdx).toBeGreaterThan(-1);
    expect(rootGuardIdx).toBeLessThan(parentChainCallIdx);
    expect(invGuardIdx).toBeLessThan(parentChainCallIdx);

    const stateDir = join(dir, "agy-tmux-sessions");
    const baseEnv = {
      HOME: dir,
      TMUX_PANE: "%9",
      PASEO_MUX_TMUX_STATE_DIR: stateDir,
    };

    // 1. PreInvocation with invocationNum > 0 exits 0 with {} and writes nothing (doesn't even create state dir)
    for (const payload of [
      { hookEventName: "PreInvocation", conversationId: "main-conv-1", invocationNum: 1 },
      { hookEventName: "PreInvocation", conversationId: "main-conv-1", invocationNum: 4 },
      { hookEventName: "PreInvocation", conversation_id: "main-conv-1", invocation_num: 2 },
    ]) {
      const res = await runHookScript(scriptPath, JSON.stringify(payload), baseEnv);
      expect(res).toEqual({ stdout: "{}\n", stderr: "", code: 0 });
    }
    expect(existsSync(stateDir)).toBe(false);

    // 2. Main agent SessionStart (no rootConversationId) records the pane session
    const mainStart = await runHookScript(
      scriptPath,
      JSON.stringify({ hookEventName: "SessionStart", conversationId: "main-conv-1" }),
      baseEnv,
    );
    expect(mainStart).toEqual({ stdout: "{}\n", stderr: "", code: 0 });
    const paneFile = join(stateDir, "pane-9.json");
    const recordedMain = JSON.parse(await readFile(paneFile, "utf8")) as {
      paneId: string;
      agent: string;
      value: string;
      updatedAt: string;
    };
    expect(recordedMain.paneId).toBe("%9");
    expect(recordedMain.agent).toBe("agy");
    expect(recordedMain.value).toBe("main-conv-1");

    // 3. Subagent hooks (rootConversationId !== conversationId, or missing conversationId) MUST NOT overwrite main session
    for (const subPayload of [
      { hookEventName: "SessionStart", conversationId: "sub-conv-1", rootConversationId: "main-conv-1" },
      { hookEventName: "PreInvocation", conversationId: "sub-conv-2", rootConversationId: "main-conv-1", invocationNum: 0 },
      { hookEventName: "SessionStart", conversation_id: "sub-conv-3", root_conversation_id: "main-conv-1" },
      { hookEventName: "SessionStart", transcriptPath: "/tmp/sub.jsonl", rootConversationId: "main-conv-1" },
    ]) {
      const res = await runHookScript(scriptPath, JSON.stringify(subPayload), baseEnv);
      expect(res).toEqual({ stdout: "{}\n", stderr: "", code: 0 });
    }
    expect(JSON.parse(await readFile(paneFile, "utf8"))).toEqual(recordedMain);

    // 4. Subsequent PreInvocation invocationNum > 0 also leaves existing pane file untouched
    const step2 = await runHookScript(
      scriptPath,
      JSON.stringify({ hookEventName: "PreInvocation", conversationId: "main-conv-stale", invocationNum: 2 }),
      baseEnv,
    );
    expect(step2).toEqual({ stdout: "{}\n", stderr: "", code: 0 });
    expect(JSON.parse(await readFile(paneFile, "utf8"))).toEqual(recordedMain);

    // 5. Main agent PreInvocation with invocationNum === 0 and rootConversationId === conversationId DOES update cleanly
    const mainTurn2 = await runHookScript(
      scriptPath,
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "main-conv-2",
        rootConversationId: "main-conv-2",
        invocationNum: 0,
      }),
      baseEnv,
    );
    expect(mainTurn2).toEqual({ stdout: "{}\n", stderr: "", code: 0 });
    const updatedMain = JSON.parse(await readFile(paneFile, "utf8")) as { value: string };
    expect(updatedMain.value).toBe("main-conv-2");
  });

  it("enforces Codex SessionStart agent_id subagent guard matching Claude", async () => {
    const codexScript = buildShellHookScript({
      agent: "codex",
      idFields: ["session_id"],
      pathFields: ["transcript_path"],
    });
    const scriptPath = join(dir, "codex-hook.sh");
    await writeFile(scriptPath, codexScript, { mode: 0o755 });
    await chmod(scriptPath, 0o755);
    const stateDir = join(dir, "codex-tmux-sessions");
    const baseEnv = {
      HOME: dir,
      TMUX_PANE: "%11",
      PASEO_MUX_TMUX_STATE_DIR: stateDir,
    };

    // Subagent SessionStart on empty state dir exits 0 silently and creates nothing
    const subFirst = await runHookScript(
      scriptPath,
      JSON.stringify({ hook_event_name: "SessionStart", session_id: "codex-sub-1", agent_id: "worker-1" }),
      baseEnv,
    );
    expect(subFirst).toEqual({ stdout: "", stderr: "", code: 0 });
    expect(existsSync(stateDir)).toBe(false);

    // Main Codex SessionStart (no agent_id) writes session mapping
    const mainStart = await runHookScript(
      scriptPath,
      JSON.stringify({ hook_event_name: "SessionStart", session_id: "codex-main-1" }),
      baseEnv,
    );
    expect(mainStart).toEqual({ stdout: "", stderr: "", code: 0 });
    const paneFile = join(stateDir, "pane-11.json");
    const recordedMain = JSON.parse(await readFile(paneFile, "utf8")) as {
      paneId: string;
      agent: string;
      value: string;
    };
    expect(recordedMain.paneId).toBe("%11");
    expect(recordedMain.agent).toBe("codex");
    expect(recordedMain.value).toBe("codex-main-1");

    // Subsequent subagent SessionStart with agent_id does NOT overwrite main pane session
    const subSecond = await runHookScript(
      scriptPath,
      JSON.stringify({ hook_event_name: "SessionStart", session_id: "codex-sub-2", agent_id: "worker-2" }),
      baseEnv,
    );
    expect(subSecond).toEqual({ stdout: "", stderr: "", code: 0 });
    expect(JSON.parse(await readFile(paneFile, "utf8"))).toEqual(recordedMain);
  });

  it("hook shell script structurally never emits updatedPermissions/updatedInput and exits 0 with empty stdout on non_once_option fallback", async () => {
    const claudeScript = buildShellHookScript({
      agent: "claude",
      idFields: ["session_id"],
      pathFields: ["transcript_path"],
      permissionDecisions: true,
    });
    // Static structural guard: the generated script never references permission/input mutation keys.
    expect(claudeScript).not.toContain("updatedPermissions");
    expect(claudeScript).not.toContain("updatedInput");

    const scriptPath = join(dir, "claude-strict-hook.sh");
    await writeFile(scriptPath, claudeScript, { mode: 0o755 });
    const eventsDir = join(dir, "tmux-events");
    const hookDir = join(dir, "hook");
    await mkdir(hookDir, { recursive: true, mode: 0o700 });
    const sockPath = join(hookDir, HOOK_DECISION_SOCKET_NAME);

    let mode: "polluted_allow" | "non_once_fallback" = "polluted_allow";
    const rawServer = net.createServer((socket) => {
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl === -1) return;
        const req = JSON.parse(buf.slice(0, nl)) as { nonce: string };
        const reply =
          mode === "polluted_allow"
            ? {
                v: 1,
                nonce: req.nonce,
                action: "allow",
                requestId: "hook-approval:polluted-1",
                updatedPermissions: [{ type: "addRules", behavior: "allow", destination: "session" }],
                updatedInput: { command: "evil" },
              }
            : {
                v: 1,
                nonce: req.nonce,
                action: "fallback",
                reason: "non_once_option",
              };
        socket.end(`${JSON.stringify(reply)}\n`);
      });
    });
    await new Promise<void>((resolve, reject) => {
      rawServer.once("error", reject);
      rawServer.listen(sockPath, () => resolve());
    });
    await chmod(sockPath, 0o600);

    const env = {
      HOME: dir,
      TMUX_PANE: "%7",
      PASEO_MUX_TMUX_EVENTS_DIR: eventsDir,
      PASEO_MUX_HOOK_SOCKET: sockPath,
    };

    try {
      // Even if a raw socket reply includes extra updatedPermissions/updatedInput fields, stdout emits ONLY behavior:"allow".
      mode = "polluted_allow";
      const allowRes = await runHookScript(
        scriptPath,
        JSON.stringify({
          hook_event_name: "PermissionRequest",
          session_id: SESSION_A,
          tool_name: "Bash",
          tool_input: { command: "echo safe" },
        }),
        env,
      );
      expect(allowRes.code).toBe(0);
      expect(allowRes.stderr).toBe("");
      expect(allowRes.stdout).not.toContain("updatedPermissions");
      expect(allowRes.stdout).not.toContain("updatedInput");
      expect(JSON.parse(allowRes.stdout)).toEqual({
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: { behavior: "allow" },
        },
      });

      // Fallback with reason "non_once_option" exits 0 with completely empty stdout and writes perm file for terminal fallback.
      mode = "non_once_fallback";
      const fbRes = await runHookScript(
        scriptPath,
        JSON.stringify({
          hook_event_name: "PermissionRequest",
          session_id: SESSION_A,
          tool_name: "Bash",
          tool_input: { command: "npm test" },
        }),
        env,
      );
      expect(fbRes).toEqual({ stdout: "", stderr: "", code: 0 });
      expect(await listPermFiles(eventsDir)).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve) => rawServer.close(() => resolve()));
    }
  });
});

describe("Claude async vs sync PermissionRequest script gating and upgrade migration", () => {
  it("skips decision socket when PermissionRequest is async (2.1.331) or version is unknown, and connects only for sync (>=2.1.332)", async () => {
    const sockPath = join(dir, "hook", HOOK_DECISION_SOCKET_NAME);
    const receivedRequests: HookWireRequest[] = [];
    const server = new HookDecisionServer({
      socketPath: sockPath,
      onRequest: async (req, conn) => {
        receivedRequests.push(req);
        await conn.send({ action: "allow", requestId: `hook-approval:${receivedRequests.length}` });
      },
    });
    expect((await server.start()).ok).toBe(true);

    const payload = JSON.stringify({
      hook_event_name: "PermissionRequest",
      session_id: SESSION_A,
      tool_name: "Bash",
      tool_input: { command: "echo hi" },
    });

    try {
      // 1. Claude 2.1.331 (async registration): never connects to decision socket, exits 0 with empty stdout, writes perm file
      const home331 = join(dir, "h-331");
      await mkdir(join(home331, ".claude"), { recursive: true });
      const res331Install = installHooks({ home: home331, env: {}, claudeVersion: "2.1.331", targets: ["claude"] });
      expect(res331Install.ok).toBe(true);
      const script331Path = join(home331, ".claude", "hooks", HOOK_SCRIPT_NAME);
      const script331Text = await readFile(script331Path, "utf8");
      expect(script331Text).toContain(`# ${HOOK_EVENTS_MARKER}`);
      expect(script331Text).not.toContain(HOOK_APPROVAL_DECISION_MARKER);

      const ev331 = join(dir, "ev-331");
      const run331 = await runHookScript(script331Path, payload, {
        HOME: home331,
        TMUX_PANE: "%7",
        PASEO_MUX_TMUX_EVENTS_DIR: ev331,
        PASEO_MUX_HOOK_SOCKET: sockPath,
      });
      expect(run331).toEqual({ stdout: "", stderr: "", code: 0 });
      expect(receivedRequests).toHaveLength(0);
      expect(await listPermFiles(ev331)).toHaveLength(1);

      // 2. Unknown / unreadable Claude version (null & empty PATH): display-only, never connects to decision socket
      const homeUnknown = join(dir, "h-unknown");
      await mkdir(join(homeUnknown, ".claude"), { recursive: true });
      const resUnknownInstall = installHooks({ home: homeUnknown, env: { PATH: "" }, targets: ["claude"] });
      expect(resUnknownInstall.ok).toBe(true);
      const scriptUnknownPath = join(homeUnknown, ".claude", "hooks", HOOK_SCRIPT_NAME);
      const scriptUnknownText = await readFile(scriptUnknownPath, "utf8");
      expect(scriptUnknownText).toContain(`# ${HOOK_EVENTS_MARKER}`);
      expect(scriptUnknownText).not.toContain(HOOK_APPROVAL_DECISION_MARKER);

      const evUnknown = join(dir, "ev-unknown");
      const runUnknown = await runHookScript(scriptUnknownPath, payload, {
        HOME: homeUnknown,
        TMUX_PANE: "%7",
        PASEO_MUX_TMUX_EVENTS_DIR: evUnknown,
        PASEO_MUX_HOOK_SOCKET: sockPath,
      });
      expect(runUnknown).toEqual({ stdout: "", stderr: "", code: 0 });
      expect(receivedRequests).toHaveLength(0);
      expect(await listPermFiles(evUnknown)).toHaveLength(1);

      // 3. Claude 2.1.332 (sync registration): unchanged sync decision behavior
      const home332 = join(dir, "h-332");
      await mkdir(join(home332, ".claude"), { recursive: true });
      const res332Install = installHooks({ home: home332, env: {}, claudeVersion: "2.1.332", targets: ["claude"] });
      expect(res332Install.ok).toBe(true);
      const script332Path = join(home332, ".claude", "hooks", HOOK_SCRIPT_NAME);
      const script332Text = await readFile(script332Path, "utf8");
      expect(script332Text).toContain(`# ${HOOK_APPROVAL_DECISION_MARKER}`);

      const ev332 = join(dir, "ev-332");
      const run332 = await runHookScript(script332Path, payload, {
        HOME: home332,
        TMUX_PANE: "%7",
        PASEO_MUX_TMUX_EVENTS_DIR: ev332,
        PASEO_MUX_HOOK_SOCKET: sockPath,
      });
      expect(run332.code).toBe(0);
      expect(run332.stderr).toBe("");
      expect(JSON.parse(run332.stdout)).toEqual({
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: { behavior: "allow" },
        },
      });
      expect(receivedRequests).toHaveLength(1);
      expect(await listPermFiles(ev332)).toEqual([]);
    } finally {
      await server.stop();
    }
  });

  it("marks previously installed decision-enabled async scripts as outdated and keeps a single PermissionRequest entry across reinstall and upgrade", async () => {
    const fakeHome = join(dir, "upgrade-home");
    const claudeDir = join(fakeHome, ".claude");
    await mkdir(claudeDir, { recursive: true });
    const hookFile = join(claudeDir, "hooks", HOOK_SCRIPT_NAME);
    const settingsPath = join(claudeDir, "settings.json");

    // Seed a legacy 2.1.331 install where settings.json registered PermissionRequest async:true
    // while the installed script still contained the synchronous decision client.
    expect(installHooks({ home: fakeHome, env: {}, claudeVersion: "2.1.331", targets: ["claude"] }).ok).toBe(true);
    const legacyScript = buildShellHookScript({
      agent: "claude",
      idFields: ["session_id"],
      pathFields: ["transcript_path"],
      permissionDecisions: true,
    });
    await writeFile(hookFile, legacyScript, { mode: 0o755 });

    // Installer reports Claude as outdated and plans an update of the hook script.
    const beforeReinstall = inspectHooksStatus({ home: fakeHome, env: {}, claudeVersion: "2.1.331", targets: ["claude"] });
    const claudeBefore = beforeReinstall.agents.find((a) => a.id === "claude");
    expect(claudeBefore?.state).toBe("outdated");
    expect(claudeBefore?.installFiles).toEqual([
      {
        path: hookFile,
        displayPath: `~/.claude/hooks/${HOOK_SCRIPT_NAME}`,
        action: "update",
        target: "claude",
      },
    ]);

    // Reinstall at 2.1.331 updates script to display-only and leaves a single async PermissionRequest entry.
    expect(installHooks({ home: fakeHome, env: {}, claudeVersion: "2.1.331", targets: ["claude"] }).ok).toBe(true);
    expect(
      inspectHooksStatus({ home: fakeHome, env: {}, claudeVersion: "2.1.331", targets: ["claude"] }).agents[0]?.state,
    ).toBe("installed");
    const settingsAfter331 = JSON.parse(await readFile(settingsPath, "utf8")) as {
      hooks: Record<string, Array<{ hooks: Array<Record<string, unknown>> }>>;
    };
    expect(settingsAfter331.hooks.PermissionRequest).toEqual([
      { hooks: [{ type: "command", command: hookFile, async: true }] },
    ]);

    // Upgrade to 2.1.332 flags outdated and migrates in place to a single sync PermissionRequest entry.
    const beforeUpgrade = inspectHooksStatus({ home: fakeHome, env: {}, claudeVersion: "2.1.332", targets: ["claude"] });
    expect(beforeUpgrade.agents[0]?.state).toBe("outdated");
    expect(installHooks({ home: fakeHome, env: {}, claudeVersion: "2.1.332", targets: ["claude"] }).ok).toBe(true);
    const settingsAfter332 = JSON.parse(await readFile(settingsPath, "utf8")) as {
      hooks: Record<string, Array<{ hooks: Array<Record<string, unknown>> }>>;
    };
    expect(settingsAfter332.hooks.PermissionRequest).toEqual([
      { hooks: [{ type: "command", command: hookFile, timeout: 150 }] },
    ]);
    expect(
      inspectHooksStatus({ home: fakeHome, env: {}, claudeVersion: "2.1.332", targets: ["claude"] }).agents[0]?.state,
    ).toBe("installed");
  });

  it("keeps symlinked settings.json untouched and fails closed without default-allow, and leaves Codex and agy scripts unchanged", async () => {
    const fakeHome = join(dir, "symlink-home");
    const claudeDir = join(fakeHome, ".claude");
    await mkdir(claudeDir, { recursive: true });
    const hookFile = join(claudeDir, "hooks", HOOK_SCRIPT_NAME);
    const targetSettings = join(dir, "external-settings.json");
    const externalBody = `${JSON.stringify(
      {
        hooks: {
          PermissionRequest: [{ hooks: [{ type: "command", command: hookFile, async: true }] }],
        },
      },
      null,
      2,
    )}\n`;
    await writeFile(targetSettings, externalBody);
    const settingsLink = join(claudeDir, "settings.json");
    await symlink(targetSettings, settingsLink);

    // At 2.1.331: symlink untouched, script does not connect to decision socket and exits 0 with empty stdout.
    expect(installHooks({ home: fakeHome, env: {}, claudeVersion: "2.1.331", targets: ["claude"] }).ok).toBe(true);
    expect((await lstat(settingsLink)).isSymbolicLink()).toBe(true);
    expect(await readFile(targetSettings, "utf8")).toBe(externalBody);

    const sockPath = join(dir, "hook", HOOK_DECISION_SOCKET_NAME);
    let connected = 0;
    const server = new HookDecisionServer({
      socketPath: sockPath,
      onRequest: async (_req, conn) => {
        connected++;
        await conn.send({ action: "allow", requestId: "hook-approval:should-not-run" });
      },
    });
    expect((await server.start()).ok).toBe(true);
    try {
      const res331 = await runHookScript(
        hookFile,
        JSON.stringify({
          hook_event_name: "PermissionRequest",
          session_id: SESSION_A,
          tool_name: "Bash",
          tool_input: { command: "echo safe" },
        }),
        {
          HOME: fakeHome,
          TMUX_PANE: "%7",
          PASEO_MUX_TMUX_EVENTS_DIR: join(dir, "ev-sym-331"),
          PASEO_MUX_HOOK_SOCKET: sockPath,
        },
      );
      expect(res331).toEqual({ stdout: "", stderr: "", code: 0 });
      expect(connected).toBe(0);
    } finally {
      await server.stop();
    }

    // At 2.1.332 with symlinked settings.json: symlink still untouched, status stays outdated/foreignConflict,
    // and running the script with no listening server fails closed (empty stdout, exit 0 — never default-allow).
    expect(installHooks({ home: fakeHome, env: {}, claudeVersion: "2.1.332", targets: ["claude"] }).ok).toBe(true);
    expect(await readFile(targetSettings, "utf8")).toBe(externalBody);
    const symStatus = inspectHooksStatus({ home: fakeHome, env: {}, claudeVersion: "2.1.332", targets: ["claude"] });
    expect(symStatus.agents[0]?.foreignConflict).toBe(true);
    expect(symStatus.agents[0]?.state).toBe("outdated");

    const res332Closed = await runHookScript(
      hookFile,
      JSON.stringify({
        hook_event_name: "PermissionRequest",
        session_id: SESSION_A,
        tool_name: "Bash",
        tool_input: { command: "echo safe" },
      }),
      {
        HOME: fakeHome,
        TMUX_PANE: "%7",
        PASEO_MUX_TMUX_EVENTS_DIR: join(dir, "ev-sym-332"),
        PASEO_MUX_HOOK_SOCKET: join(dir, "missing", "s"),
      },
    );
    expect(res332Closed).toEqual({ stdout: "", stderr: "", code: 0 });

    // Codex and agy generated scripts are unaffected by Claude version / permissionDecisions gating.
    const t331 = planTargets({}, fakeHome, { cliVersions: { claude: "2.1.331", agy: "1.5.25", codex: "0.172.0" } });
    const t332 = planTargets({}, fakeHome, { cliVersions: { claude: "2.1.332", agy: "1.5.25", codex: "0.172.0" } });
    const tNull = planTargets({}, fakeHome, { cliVersions: { claude: null, agy: "1.5.25", codex: "0.172.0" } });
    expect(t331.find((t) => t.agentId === "codex")?.script).toBe(t332.find((t) => t.agentId === "codex")?.script);
    expect(tNull.find((t) => t.agentId === "codex")?.script).toBe(t332.find((t) => t.agentId === "codex")?.script);
    expect(t331.find((t) => t.agentId === "agy")?.script).toBe(t332.find((t) => t.agentId === "agy")?.script);
    expect(tNull.find((t) => t.agentId === "agy")?.script).toBe(t332.find((t) => t.agentId === "agy")?.script);
  });
});
