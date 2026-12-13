import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOOK_EVENTS_MARKER, HOOK_PID_ANCESTRY_MARKER, HOOK_SCRIPT_NAME, PI_HOOK_EXT_NAME, TMUX_HOOK_MARKER } from "../shared/persisted-names.js";
import { BackendError } from "../server/backend/types.js";
import { listHookIntegrations } from "../server/backend/hook-store.js";
import { checkBackendStatus } from "../server/backend/status.js";
import { createTmuxClient, TMUX_FIELD_SEP } from "../server/tmux/client.js";
import { isNoServerError } from "../server/tmux/exec.js";
import { createRexClient } from "../server/rex/client.js";
import { isRexServerUnreachable } from "../server/rex/transport.js";
import { createHerdrCoreClient } from "../server/herdr-core/client.js";

const SEP = TMUX_FIELD_SEP;

let dir: string;
const servers: Server[] = [];
const sockets: Socket[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "backend-health-reasons-"));
});

afterEach(async () => {
  vi.useRealTimers();
  for (const sock of sockets.splice(0)) sock.destroy();
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await rm(dir, { recursive: true, force: true });
});

async function startUnixServer(onConnection: (sock: Socket) => void, name = "hc.sock"): Promise<string> {
  const socketPath = join(dir, name);
  const server = createServer((sock) => {
    sockets.push(sock);
    sock.on("error", () => {});
    onConnection(sock);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return socketPath;
}

describe("tmux health probe classification", () => {
  it("isNoServerError classifies no-server messages true and permission/timeout/ENOENT errors false", () => {
    expect(isNoServerError({ stderr: "no server running on /tmp/tmux-1000/default\n" })).toBe(true);
    expect(isNoServerError({ stderr: "error connecting to /tmp/tmux-1000/default (No such file or directory)\n" })).toBe(true);
    expect(isNoServerError({ stderr: "failed to connect to server\n" })).toBe(true);
    expect(isNoServerError({ stderr: "no sessions\n" })).toBe(true);

    // Permission denied must NEVER be treated as "no server running"
    expect(
      isNoServerError({
        stderr: "error connecting to /tmp/tmux-1000/default (Permission denied)\n",
        message: "Command failed: tmux list-sessions",
      }),
    ).toBe(false);
    expect(
      isNoServerError({
        stderr: "error connecting to /tmp/tmux-1000/default (Operation not permitted)\n",
      }),
    ).toBe(false);
    expect(isNoServerError(Object.assign(new Error("EACCES"), { code: "EACCES", stderr: "error connecting to /tmp/tmux" }))).toBe(
      false,
    );
    expect(isNoServerError(Object.assign(new Error("EPERM"), { code: "EPERM", stderr: "no server running" }))).toBe(false);

    // Timeouts / killed processes must NEVER be treated as "no server running"
    expect(isNoServerError(Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT", stderr: "no server running" }))).toBe(false);
    expect(isNoServerError(Object.assign(new Error("Command timed out"), { killed: true, stderr: "error connecting to /tmp/x" }))).toBe(
      false,
    );
    expect(isNoServerError({ message: "Command timed out while connecting to server" })).toBe(false);
    expect(isNoServerError(Object.assign(new Error("spawn tmux ENOENT"), { code: "ENOENT" }))).toBe(false);
  });

  it("classifies healthy, no-server, ENOENT, timeout, EACCES, unparsable -V, and list-sessions failures", async () => {
    // 1. Healthy with active sessions preserves exact shape (no reason field)
    const healthy = createTmuxClient({
      execTmux: async (args) => {
        if (args[0] === "-V") return { stdout: "tmux 3.4\n", stderr: "" };
        if (args[0] === "list-sessions") return { stdout: `$0${SEP}work${SEP}1${SEP}1\n`, stderr: "" };
        return { stdout: "", stderr: "" };
      },
    });
    expect(await healthy.tmuxStatus()).toEqual({ installed: true, running: true, version: "3.4", sessions: 1 });
    await expect(healthy.ping()).resolves.toMatchObject({ type: "pong", version: "3.4" });

    // 2. Installed with no server running is healthy/ready (no reason error, ping succeeds)
    const noServer = createTmuxClient({
      execTmux: async (args) => {
        if (args[0] === "-V") return { stdout: "tmux 3.4\n", stderr: "" };
        throw Object.assign(new Error("no server running"), {
          code: 1,
          stderr: "no server running on /tmp/tmux-1000/default\n",
        });
      },
    });
    const noServerStatus = await noServer.tmuxStatus();
    expect(noServerStatus).toMatchObject({ installed: true, running: false, version: "3.4", sessions: 0 });
    expect(noServerStatus.reason).toBeUndefined();
    await expect(noServer.ping()).resolves.toMatchObject({ type: "pong", version: "3.4" });

    // 3. ENOENT -> not_installed (keeps code tmux_not_installed)
    const missing = createTmuxClient({
      execTmux: async () => {
        throw Object.assign(new Error("spawn tmux ENOENT"), { code: "ENOENT" });
      },
    });
    expect(await missing.tmuxStatus()).toMatchObject({
      installed: false,
      running: false,
      version: null,
      sessions: 0,
      reason: "not_installed",
    });
    await expect(missing.ping()).rejects.toSatisfy(
      (err: unknown) => err instanceof BackendError && err.code === "tmux_not_installed" && err.healthReason === "not_installed",
    );

    // 4. Timeout on -V -> failed
    const timedOutVersion = createTmuxClient({
      execTmux: async () => {
        throw Object.assign(new Error("Command failed: tmux -V"), { killed: true, code: "ETIMEDOUT" });
      },
    });
    expect(await timedOutVersion.tmuxStatus()).toMatchObject({ installed: false, reason: "failed" });
    await expect(timedOutVersion.ping()).rejects.toSatisfy(
      (err: unknown) => err instanceof BackendError && err.code === "tmux_unavailable" && err.healthReason === "failed",
    );

    // 5. EACCES on -V -> failed
    const eaccesVersion = createTmuxClient({
      execTmux: async () => {
        throw Object.assign(new Error("spawn tmux EACCES"), { code: "EACCES" });
      },
    });
    expect(await eaccesVersion.tmuxStatus()).toMatchObject({ installed: false, reason: "failed" });
    await expect(eaccesVersion.ping()).rejects.toSatisfy(
      (err: unknown) => err instanceof BackendError && err.code === "tmux_unavailable" && err.healthReason === "failed",
    );

    // 6. Unparsable -V output -> failed (NOT not_installed, NOT ready)
    for (const badStdout of ["", "not-tmux 1.0\n", "usage: foo\n"]) {
      const unparsable = createTmuxClient({
        execTmux: async () => ({ stdout: badStdout, stderr: "" }),
      });
      expect(await unparsable.tmuxStatus()).toMatchObject({
        installed: false,
        running: false,
        version: null,
        sessions: 0,
        reason: "failed",
      });
      await expect(unparsable.ping()).rejects.toSatisfy(
        (err: unknown) => err instanceof BackendError && err.code === "tmux_unavailable" && err.healthReason === "failed",
      );
    }

    // 7. list-sessions Permission denied -> failed (not no-server)
    const permDeniedSessions = createTmuxClient({
      execTmux: async (args) => {
        if (args[0] === "-V") return { stdout: "tmux 3.4\n", stderr: "" };
        throw Object.assign(new Error("Command failed: tmux list-sessions"), {
          code: 1,
          stderr: "error connecting to /tmp/tmux-1000/default (Permission denied)\n",
        });
      },
    });
    expect(await permDeniedSessions.tmuxStatus()).toMatchObject({
      installed: true,
      running: false,
      version: "3.4",
      sessions: 0,
      reason: "failed",
    });
    await expect(permDeniedSessions.ping()).rejects.toSatisfy(
      (err: unknown) => err instanceof BackendError && err.code === "tmux_unavailable" && err.healthReason === "failed",
    );

    // 8. list-sessions timeout -> failed
    const timeoutSessions = createTmuxClient({
      execTmux: async (args) => {
        if (args[0] === "-V") return { stdout: "tmux 3.4\n", stderr: "" };
        throw Object.assign(new Error("Command timed out"), { killed: true, code: "ETIMEDOUT" });
      },
    });
    expect(await timeoutSessions.tmuxStatus()).toMatchObject({
      installed: true,
      running: false,
      version: "3.4",
      sessions: 0,
      reason: "failed",
    });
    await expect(timeoutSessions.ping()).rejects.toSatisfy(
      (err: unknown) => err instanceof BackendError && err.code === "tmux_unavailable" && err.healthReason === "failed",
    );
  });
});

describe("Rex health probe classification", () => {
  it("isRexServerUnreachable returns true on exit code 4 and false on EACCES/EPERM/ETIMEDOUT/killed", () => {
    expect(isRexServerUnreachable(Object.assign(new Error("server unreachable"), { code: 4 }))).toBe(true);
    expect(isRexServerUnreachable({ status: 4 })).toBe(true);
    expect(isRexServerUnreachable({ stderr: "Rex server is not running" })).toBe(true);

    expect(isRexServerUnreachable(Object.assign(new Error("EACCES"), { code: "EACCES", stderr: "server unreachable" }))).toBe(false);
    expect(isRexServerUnreachable(Object.assign(new Error("EPERM"), { code: "EPERM", stderr: "not running" }))).toBe(false);
    expect(isRexServerUnreachable(Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT", stderr: "server unreachable" }))).toBe(
      false,
    );
    expect(isRexServerUnreachable(Object.assign(new Error("killed"), { killed: true, code: 4, stderr: "server unreachable" }))).toBe(
      false,
    );
    expect(isRexServerUnreachable({ stderr: "Permission denied: /run/rex.sock (server unreachable)" })).toBe(false);
  });

  it("classifies ENOENT, Perl rex, exit code 4, timeout, EACCES, and invalid server status JSON", async () => {
    // 1. ENOENT -> not_installed (keeps code rex_unavailable)
    const missing = createRexClient({
      execRex: async () => {
        throw Object.assign(new Error("spawn rex ENOENT"), { code: "ENOENT" });
      },
    });
    expect(await missing.rexStatus()).toMatchObject({ installed: false, running: false, reason: "not_installed" });
    await expect(missing.ping()).rejects.toSatisfy(
      (err: unknown) => err instanceof BackendError && err.code === "rex_unavailable" && err.healthReason === "not_installed",
    );

    // 2. Non-Superlogical Perl (R)?ex or unparsable JSON -> failed (NOT not_installed)
    for (const badVersion of ["Rex 1.14.0 (Perl)\n", "{not-json", "{}"]) {
      const perl = createRexClient({
        execRex: async () => ({ stdout: badVersion, stderr: "" }),
      });
      expect(await perl.rexStatus()).toMatchObject({ installed: false, running: false, reason: "failed" });
      await expect(perl.ping()).rejects.toSatisfy(
        (err: unknown) => err instanceof BackendError && err.code === "rex_unavailable" && err.healthReason === "failed",
      );
    }

    // 3. Timeout and EACCES on version --json -> failed
    for (const versionErr of [
      Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT", killed: true }),
      Object.assign(new Error("EACCES"), { code: "EACCES" }),
      Object.assign(new Error("exit 2"), { code: 2 }),
    ]) {
      const brokenVersion = createRexClient({
        execRex: async () => {
          throw versionErr;
        },
      });
      expect(await brokenVersion.rexStatus()).toMatchObject({ installed: false, running: false, reason: "failed" });
      await expect(brokenVersion.ping()).rejects.toSatisfy(
        (err: unknown) => err instanceof BackendError && err.code === "rex_unavailable" && err.healthReason === "failed",
      );
    }

    // 4. Exit code 4 on server status -> not_running
    const stopped = createRexClient({
      execRex: async (args) => {
        if (args[1] === "version") return { stdout: JSON.stringify({ rex_version: "0.5.1" }), stderr: "" };
        throw Object.assign(new Error("server unreachable"), { code: 4 });
      },
    });
    expect(await stopped.rexStatus()).toMatchObject({
      installed: true,
      running: false,
      version: "0.5.1",
      reason: "not_running",
    });
    await expect(stopped.ping()).rejects.toSatisfy(
      (err: unknown) => err instanceof BackendError && err.code === "rex_unavailable" && err.healthReason === "not_running",
    );

    // 5. Timeout and EACCES on server status -> failed
    for (const statusErr of [
      Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT", killed: true }),
      Object.assign(new Error("EACCES"), { code: "EACCES" }),
      Object.assign(new Error("EPERM"), { code: "EPERM" }),
    ]) {
      const failedStatus = createRexClient({
        execRex: async (args) => {
          if (args[1] === "version") return { stdout: JSON.stringify({ rex_version: "0.5.1" }), stderr: "" };
          throw statusErr;
        },
      });
      expect(await failedStatus.rexStatus()).toMatchObject({
        installed: true,
        running: false,
        version: "0.5.1",
        reason: "failed",
      });
      await expect(failedStatus.ping()).rejects.toSatisfy(
        (err: unknown) => err instanceof BackendError && err.code === "rex_unavailable" && err.healthReason === "failed",
      );
    }

    // 6. Invalid JSON from server status --json -> failed
    for (const badStatusJson of ["not-json\n", "[1,2,3]\n"]) {
      const badStatus = createRexClient({
        execRex: async (args) => {
          if (args[1] === "version") return { stdout: JSON.stringify({ rex_version: "0.5.1" }), stderr: "" };
          return { stdout: badStatusJson, stderr: "" };
        },
      });
      expect(await badStatus.rexStatus()).toMatchObject({
        installed: true,
        running: false,
        version: "0.5.1",
        sessions: 0,
        blocks: 0,
        reason: "failed",
        diagnostic: "rex server status returned invalid JSON",
      });
      await expect(badStatus.ping()).rejects.toSatisfy(
        (err: unknown) => err instanceof BackendError && err.code === "rex_unavailable" && err.healthReason === "failed",
      );
    }

    // 7. Healthy running Rex omits reason
    const running = createRexClient({
      execRex: async (args) => {
        if (args[1] === "version") return { stdout: JSON.stringify({ rex_version: "0.5.1" }), stderr: "" };
        return { stdout: JSON.stringify({ rex_version: "0.5.1", sessions: 2, blocks: 3 }), stderr: "" };
      },
    });
    const okStatus = await running.rexStatus();
    expect(okStatus).toEqual({ installed: true, running: true, version: "0.5.1", sessions: 2, blocks: 3 });
    expect(okStatus.reason).toBeUndefined();
    await expect(running.ping()).resolves.toMatchObject({ type: "pong", version: "0.5.1" });
  });
});

describe("herdr-core health probe classification", () => {
  it("classifies missing socket ENOENT as not_running (never not_installed)", async () => {
    const client = createHerdrCoreClient({ socketPath: join(dir, "missing.sock") });
    try {
      expect(await client.hcStatus()).toMatchObject({
        available: false,
        reason: "not_running",
      });
      await expect(client.ping()).rejects.toSatisfy(
        (err: unknown) => err instanceof BackendError && err.code === "hc_unavailable" && err.healthReason === "not_running",
      );
    } finally {
      client.dispose();
    }
  });

  it("classifies stale socket (ECONNREFUSED) as failed", async () => {
    // Create a socket file on disk by binding a server and then leaving a non-listening file/stale socket.
    // On POSIX, connecting to a regular file or closed socket file produces ECONNREFUSED or ENOTSOCK (not ENOENT).
    const stalePath = join(dir, "stale.sock");
    await writeFile(stalePath, "");
    const client = createHerdrCoreClient({ socketPath: stalePath });
    try {
      expect(await client.hcStatus()).toMatchObject({ available: false, reason: "failed" });
      await expect(client.ping()).rejects.toSatisfy(
        (err: unknown) => err instanceof BackendError && err.code === "hc_unavailable" && err.healthReason === "failed",
      );
    } finally {
      client.dispose();
    }
  });

  it("classifies EACCES socket as failed", async () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) return;
    const restrictedDir = join(dir, "no-access");
    await mkdir(restrictedDir, { mode: 0o700 });
    const sockPath = join(restrictedDir, "hc.sock");
    const server = createServer(() => {});
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    await chmod(sockPath, 0o000);
    await chmod(restrictedDir, 0o000);
    const client = createHerdrCoreClient({ socketPath: sockPath });
    try {
      expect(await client.hcStatus()).toMatchObject({ available: false, reason: "failed" });
      await expect(client.ping()).rejects.toSatisfy(
        (err: unknown) => err instanceof BackendError && err.code === "hc_unavailable" && err.healthReason === "failed",
      );
    } finally {
      client.dispose();
      await chmod(restrictedDir, 0o700).catch(() => {});
      await chmod(sockPath, 0o600).catch(() => {});
    }
  });

  it("classifies closed socket, invalid JSON, non-object server.status, and timeout as failed", async () => {
    // 1. Socket closes immediately without answering
    const closingPath = await startUnixServer((sock) => {
      sock.end();
    }, "closing.sock");
    const closingClient = createHerdrCoreClient({ socketPath: closingPath });
    try {
      expect(await closingClient.hcStatus()).toMatchObject({ available: false, reason: "failed" });
      await expect(closingClient.ping()).rejects.toSatisfy(
        (err: unknown) => err instanceof BackendError && err.code === "hc_unavailable" && err.healthReason === "failed",
      );
    } finally {
      closingClient.dispose();
    }

    // 2. Invalid JSON response
    const badJsonPath = await startUnixServer((sock) => {
      sock.once("data", () => {
        sock.write("{invalid-json\n");
      });
    }, "bad-json.sock");
    const badJsonClient = createHerdrCoreClient({ socketPath: badJsonPath });
    try {
      expect(await badJsonClient.hcStatus()).toMatchObject({ available: false, reason: "failed" });
      await expect(badJsonClient.ping()).rejects.toSatisfy(
        (err: unknown) => err instanceof BackendError && err.code === "hc_unavailable" && err.healthReason === "failed",
      );
    } finally {
      badJsonClient.dispose();
    }

    // 3. Non-object server.status payload (null / array / primitive)
    let statusPayload: unknown = null;
    const weirdStatusPath = await startUnixServer((sock) => {
      let buf = "";
      sock.setEncoding("utf8");
      sock.on("data", (chunk: string) => {
        buf += chunk;
        let nl = buf.indexOf("\n");
        while (nl !== -1) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          nl = buf.indexOf("\n");
          if (!line.trim()) continue;
          const req = JSON.parse(line) as { id: number; method: string };
          if (req.method === "hello") {
            sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { generation: 1, version: "0.1.23" } })}\n`);
          } else if (req.method === "server.status") {
            sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: statusPayload })}\n`);
          }
        }
      });
    }, "weird-status.sock");
    const weirdClient = createHerdrCoreClient({ socketPath: weirdStatusPath });
    try {
      for (const payload of [null, [], "ok", 42]) {
        statusPayload = payload;
        expect(await weirdClient.hcStatus()).toMatchObject({
          available: false,
          reason: "failed",
          diagnostic: "herdr-core server.status returned an unexpected response",
        });
        await expect(weirdClient.ping()).rejects.toSatisfy(
          (err: unknown) => err instanceof BackendError && err.code === "hc_unavailable" && err.healthReason === "failed",
        );
      }

      // Healthy object response succeeds with reason omitted
      statusPayload = { version: "0.1.23", live: 2 };
      const ok = await weirdClient.hcStatus();
      expect(ok).toEqual({ available: true, socketPath: weirdStatusPath, version: "0.1.23", liveTerminals: 2 });
      expect(ok.reason).toBeUndefined();
      await expect(weirdClient.ping()).resolves.toMatchObject({ type: "pong", version: "0.1.23" });
    } finally {
      weirdClient.dispose();
    }

    // 4. Timeout on silent socket -> failed
    const silentPath = await startUnixServer(() => {
      // accept and never reply
    }, "silent.sock");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const silentClient = createHerdrCoreClient({ socketPath: silentPath });
    try {
      const pendingStatus = silentClient.hcStatus();
      await vi.advanceTimersByTimeAsync(5000);
      expect(await pendingStatus).toMatchObject({ available: false, reason: "failed" });

      const pendingPing = silentClient.ping().catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(5000);
      const pingErr = await pendingPing;
      expect(pingErr).toBeInstanceOf(BackendError);
      expect((pingErr as BackendError).code).toBe("hc_unavailable");
      expect((pingErr as BackendError).healthReason).toBe("failed");
    } finally {
      silentClient.dispose();
    }
  });
});

describe("hook-store inspection states", () => {
  it("reports current, outdated, not_installed, dir missing, and regular-file dir accurately", async () => {
    const home = join(dir, "home");
    // claude -> current
    await mkdir(join(home, ".claude", "hooks"), { recursive: true });
    await writeFile(
      join(home, ".claude", "hooks", HOOK_SCRIPT_NAME),
      `#!/bin/sh\n# ${TMUX_HOOK_MARKER}\n# ${HOOK_PID_ANCESTRY_MARKER}\n# ${HOOK_EVENTS_MARKER}\n`,
    );
    // codex -> outdated (missing HOOK_PID_ANCESTRY_MARKER)
    await mkdir(join(home, ".codex", "hooks"), { recursive: true });
    await writeFile(join(home, ".codex", "hooks", HOOK_SCRIPT_NAME), `#!/bin/sh\n# ${TMUX_HOOK_MARKER}\n`);
    // agy -> dir exists, hook missing
    await mkdir(join(home, ".gemini", "config"), { recursive: true });
    // pi -> dir missing

    const entries = await listHookIntegrations("tmux hook", { home, env: {} });
    const byTarget = new Map(entries.map((entry) => [entry.target, entry]));
    expect(byTarget.get("claude")).toMatchObject({ available: true, state: "current" });
    expect(byTarget.get("codex")).toMatchObject({ available: true, state: "outdated" });
    expect(byTarget.get("antigravity-cli")).toMatchObject({ available: true, state: "not_installed" });
    expect(byTarget.get("pi")).toMatchObject({ available: false, state: "not_installed" });

    // Non-directory at config path -> available: false, state: "not_installed"
    await mkdir(join(home, ".pi"), { recursive: true });
    await writeFile(join(home, ".pi", "agent"), "not a directory");
    const withFileDir = await listHookIntegrations("tmux hook", { home, env: {} });
    expect(withFileDir.find((e) => e.target === "pi")).toMatchObject({ available: false, state: "not_installed" });
  });

  it("reports state: unknown (and available: true) on EACCES/EPERM/EIO for hook file or config dir", async () => {
    const home = join(dir, "fs-mock-home");
    const claudeDir = join(home, ".claude");
    const claudeHook = join(claudeDir, "hooks", HOOK_SCRIPT_NAME);
    const codexDir = join(home, ".codex");
    const piDir = join(home, ".pi", "agent");
    const piHook = join(piDir, "extensions", PI_HOOK_EXT_NAME);

    const eacces = () => Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    const eio = () => Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    const enoent = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });

    const entries = await listHookIntegrations("herdr-core", {
      home,
      env: {},
      fs: {
        stat: async (p) => {
          if (p === claudeDir) return { isDirectory: () => true };
          if (p === codexDir) throw eacces();
          if (p === piDir) return { isDirectory: () => true };
          throw enoent();
        },
        lstat: async (p) => {
          if (p === claudeHook) return { isFile: () => true, size: 100 };
          if (p === piHook) throw eio();
          throw enoent();
        },
        readFile: async (p) => {
          if (p === claudeHook) throw eacces();
          throw enoent();
        },
      },
    });
    const byTarget = new Map(entries.map((entry) => [entry.target, entry]));
    // Unreadable hook file -> available: true, state: "unknown"
    expect(byTarget.get("claude")).toMatchObject({ available: true, state: "unknown" });
    // Unreadable dir (stat EACCES) -> available: true (NOT false!), state: "unknown"
    expect(byTarget.get("codex")).toMatchObject({ available: true, state: "unknown" });
    // lstat EIO -> available: true, state: "unknown"
    expect(byTarget.get("pi")).toMatchObject({ available: true, state: "unknown" });
    // ENOENT dir -> available: false, state: "not_installed"
    expect(byTarget.get("antigravity-cli")).toMatchObject({ available: false, state: "not_installed" });
  });

  it("reports state: unknown with real chmod 000 on hook file and directory (non-root)", async () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) return;
    const home = join(dir, "chmod-home");
    const claudeHooks = join(home, ".claude", "hooks");
    const claudeHookFile = join(claudeHooks, HOOK_SCRIPT_NAME);
    const codexDir = join(home, ".codex");
    const blockedParent = join(home, "blocked-parent");
    const piDir = join(blockedParent, "pi-agent");

    await mkdir(claudeHooks, { recursive: true });
    await writeFile(claudeHookFile, `#!/bin/sh\n# ${TMUX_HOOK_MARKER}\n# ${HOOK_PID_ANCESTRY_MARKER}\n`);
    await mkdir(codexDir, { recursive: true });
    await mkdir(piDir, { recursive: true });

    await chmod(claudeHookFile, 0o000);
    await chmod(codexDir, 0o000);
    await chmod(blockedParent, 0o000);

    try {
      const entries = await listHookIntegrations("rex", {
        home,
        env: { PI_CODING_AGENT_DIR: piDir },
      });
      const byTarget = new Map(entries.map((entry) => [entry.target, entry]));
      expect(byTarget.get("claude")).toMatchObject({ available: true, state: "unknown" });
      expect(byTarget.get("codex")).toMatchObject({ available: true, state: "unknown" });
      expect(byTarget.get("pi")).toMatchObject({ available: true, state: "unknown" });
    } finally {
      await chmod(blockedParent, 0o700).catch(() => {});
      await chmod(codexDir, 0o700).catch(() => {});
      await chmod(claudeHookFile, 0o600).catch(() => {});
    }
  });
});

describe("checkBackendStatus with unknown hook state", () => {
  it("reports unknown hook state without claiming the hook is not installed", async () => {
    const result = await checkBackendStatus(
      {
        ping: async () => ({ type: "pong", version: "0.5.1", protocol: 1, capabilities: { backend: "rex" } }),
        integrationList: async () => ({
          type: "integration_list",
          integrations: [
            { target: "claude", label: "Claude Code (rex)", command: "claude", available: true, state: "unknown" },
          ],
        }),
      },
      "claude",
    );
    expect(result).toEqual({
      available: true,
      diagnostic: 'Optional rex session hook for "claude" could not be checked',
    });
  });
});
