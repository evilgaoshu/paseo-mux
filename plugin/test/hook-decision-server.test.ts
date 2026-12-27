import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  HookDecisionServer,
  MAX_HOOK_REQUEST_BYTES,
  MAX_HOOK_RESPONSE_BYTES,
  type HookDecisionConnection,
  type HookWireRequest,
} from "../server/hook-decision-server.js";
import {
  canonicalizeDeepestExistingPath,
  computeHookSocketFallbackDir,
  computeHookSocketHash8,
  HOOK_DECISION_SOCKET_NAME,
  HOOK_DECISION_SOCKET_SUBDIR,
  MAX_UNIX_SOCKET_PATH_BYTES,
  resolveHookSocketPath,
} from "../server/hook-socket-path.mjs";

const cleanupDirs: string[] = [];
const cleanupServers: Array<HookDecisionServer | net.Server> = [];

function makeShortTmpDir(prefix = "pmx-srv-"): string {
  // Use /tmp so paths stay short on macOS (104-byte sun_path limit).
  const dir = fs.mkdtempSync(path.join("/tmp", prefix));
  cleanupDirs.push(dir);
  return dir;
}

async function sendRawAndReadLine(socketPath: string, payload: string | Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = net.connect({ path: socketPath });
    let data = "";
    const timer = setTimeout(() => {
      client.destroy();
      reject(new Error(`Timed out waiting for reply from ${socketPath}`));
    }, 3_000);
    client.once("connect", () => {
      client.write(payload);
    });
    client.on("data", (chunk) => {
      data += chunk.toString("utf8");
    });
    client.once("end", () => {
      clearTimeout(timer);
      resolve(data);
    });
    client.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function openWaitingClient(socketPath: string, requestObj: Record<string, unknown>): {
  socket: net.Socket;
  replyPromise: Promise<string>;
} {
  const socket = net.connect({ path: socketPath });
  let data = "";
  const replyPromise = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("Timed out waiting for server reply"));
    }, 3_000);
    socket.once("connect", () => {
      socket.write(`${JSON.stringify(requestObj)}\n`);
    });
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8");
    });
    socket.once("end", () => {
      clearTimeout(timer);
      resolve(data);
    });
    socket.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  return { socket, replyPromise };
}

afterEach(async () => {
  while (cleanupServers.length > 0) {
    const srv = cleanupServers.pop()!;
    if (srv instanceof HookDecisionServer) {
      await srv.stop();
    } else {
      await new Promise<void>((resolve) => {
        try {
          srv.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }
  }
  while (cleanupDirs.length > 0) {
    fs.rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

describe("hook-socket-path", () => {
  it("uses primary <stateBase>/hook/s when <= 100 UTF-8 bytes and deterministic /tmp fallback when > 100 bytes", () => {
    const shortXdg = "/tmp/pmx-short";
    const primary = resolveHookSocketPath({ env: { XDG_STATE_HOME: shortXdg }, home: "/tmp", uid: 501 });
    expect(primary.ok).toBe(true);
    if (primary.ok) {
      expect(primary.source).toBe("primary");
      expect(primary.socketPath).toBe(path.join(shortXdg, "paseo-mux", HOOK_DECISION_SOCKET_SUBDIR, HOOK_DECISION_SOCKET_NAME));
      expect(primary.pathBytes).toBeLessThanOrEqual(MAX_UNIX_SOCKET_PATH_BYTES);
    }

    const longXdgA = `/tmp/${"a".repeat(95)}`;
    const longXdgB = `/tmp/${"b".repeat(95)}`;
    // Even if XDG_RUNTIME_DIR is set, fallback MUST live strictly under /tmp.
    const fbA = resolveHookSocketPath({
      env: { XDG_STATE_HOME: longXdgA, XDG_RUNTIME_DIR: "/run/user/501" },
      home: "/tmp",
      uid: 501,
    });
    const fbB = resolveHookSocketPath({
      env: { XDG_STATE_HOME: longXdgB, XDG_RUNTIME_DIR: "/run/user/501" },
      home: "/tmp",
      uid: 501,
    });
    expect(fbA.ok).toBe(true);
    expect(fbB.ok).toBe(true);
    if (fbA.ok && fbB.ok) {
      expect(fbA.source).toBe("fallback");
      expect(fbB.source).toBe("fallback");
      expect(fbA.socketDir).toMatch(/^\/tmp\/pmx-hk-501-[0-9a-f]{8}$/);
      expect(fbA.socketPath).toBe(`${fbA.socketDir}/${HOOK_DECISION_SOCKET_NAME}`);
      expect(fbA.pathBytes).toBeLessThanOrEqual(MAX_UNIX_SOCKET_PATH_BYTES);
      expect(fbA.socketPath).not.toBe(fbB.socketPath);
    }
  });

  it("fails closed when PASEO_MUX_HOOK_SOCKET exceeds 100 UTF-8 bytes", async () => {
    const tooLong = `/tmp/${"x".repeat(100)}/s`;
    expect(Buffer.byteLength(tooLong, "utf8")).toBeGreaterThan(MAX_UNIX_SOCKET_PATH_BYTES);

    const res = resolveHookSocketPath({ env: { PASEO_MUX_HOOK_SOCKET: tooLong }, home: "/tmp" });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe("path_too_long");
    }

    const server = new HookDecisionServer({
      env: { PASEO_MUX_HOOK_SOCKET: tooLong },
      home: "/tmp",
      onRequest: () => {},
    });
    cleanupServers.push(server);
    const started = await server.start();
    expect(started.ok).toBe(false);
    if (!started.ok) {
      expect(started.reason).toBe("path_too_long");
    }
    expect(server.isListening).toBe(false);
  });

  it("matches Python os.path.realpath + hashlib.sha256 hash8 even when stateBase does not yet exist (including macOS /tmp -> /private/tmp)", () => {
    const root = makeShortTmpDir("pmx-py-");
    // Deliberately point through /tmp and non-existent trailing segments.
    const nonExistentStateBase = path.join(root, "does-not-exist", "nested", "paseo-mux");
    const nodeCanonical = canonicalizeDeepestExistingPath(nonExistentStateBase);
    const nodeHash8 = computeHookSocketHash8(nonExistentStateBase);

    const pyOut = execFileSync(
      "python3",
      [
        "-c",
        "import hashlib, json, os, sys; p = os.path.realpath(sys.argv[1]); print(json.dumps({'real': p, 'h8': hashlib.sha256(p.encode('utf-8')).hexdigest()[:8]}))",
        nonExistentStateBase,
      ],
      { encoding: "utf8" },
    );
    const parsed = JSON.parse(pyOut) as { real: string; h8: string };
    expect(nodeCanonical).toBe(parsed.real);
    expect(nodeHash8).toBe(parsed.h8);

    // Also verify after creating stateBase that hash8 remains identical.
    fs.mkdirSync(nonExistentStateBase, { recursive: true });
    expect(computeHookSocketHash8(nonExistentStateBase)).toBe(parsed.h8);
  });
});

describe("HookDecisionServer security hardening & lifecycle", () => {
  it("binds in dedicated 0700 <stateBase>/hook even when <stateBase> is 0755, and hardens socket to 0600", async () => {
    const root = makeShortTmpDir();
    const xdgState = path.join(root, "xdg");
    const stateBase = path.join(xdgState, "paseo-mux");
    fs.mkdirSync(stateBase, { recursive: true, mode: 0o755 });
    fs.chmodSync(stateBase, 0o755);

    const server = new HookDecisionServer({
      env: { XDG_STATE_HOME: xdgState },
      home: root,
      onRequest: () => {},
    });
    cleanupServers.push(server);

    const started = await server.start();
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    expect(started.source).toBe("primary");
    expect(started.socketPath).toBe(path.join(stateBase, "hook", "s"));
    // Parent stateBase stays 0755; dedicated hook/ dir is 0700; socket is 0600.
    expect(fs.lstatSync(stateBase).mode & 0o777).toBe(0o755);
    expect(fs.lstatSync(started.socketDir).mode & 0o777).toBe(0o700);
    const sockStat = fs.lstatSync(started.socketPath);
    expect(sockStat.isSocket()).toBe(true);
    expect(sockStat.mode & 0o777).toBe(0o600);
  });

  it("hardens a pre-existing 0755 plugin-owned (primary & fallback) directory via chmod(0o700) + re-lstat", async () => {
    const root = makeShortTmpDir();
    const xdgState = path.join(root, "xdg");
    const hookDir = path.join(xdgState, "paseo-mux", "hook");
    fs.mkdirSync(hookDir, { recursive: true, mode: 0o755 });
    fs.chmodSync(hookDir, 0o755);
    expect(fs.lstatSync(hookDir).mode & 0o777).toBe(0o755);

    const server = new HookDecisionServer({
      env: { XDG_STATE_HOME: xdgState },
      home: root,
      onRequest: () => {},
    });
    cleanupServers.push(server);

    const started = await server.start();
    expect(started.ok).toBe(true);
    if (started.ok) expect(started.source).toBe("primary");
    expect(fs.lstatSync(hookDir).mode & 0o777).toBe(0o700);

    // Fallback dir with pre-existing 0755 also auto-tightens to 0700
    const longXdg = path.join(root, "f".repeat(85));
    const expectedFallbackDir = computeHookSocketFallbackDir(path.join(longXdg, "paseo-mux"));
    cleanupDirs.push(expectedFallbackDir);
    fs.mkdirSync(expectedFallbackDir, { recursive: true, mode: 0o755 });
    fs.chmodSync(expectedFallbackDir, 0o755);
    expect(fs.lstatSync(expectedFallbackDir).mode & 0o777).toBe(0o755);

    const fallbackServer = new HookDecisionServer({
      env: { XDG_STATE_HOME: longXdg },
      home: root,
      onRequest: () => {},
    });
    cleanupServers.push(fallbackServer);

    const fbStarted = await fallbackServer.start();
    expect(fbStarted.ok).toBe(true);
    if (fbStarted.ok) expect(fbStarted.source).toBe("fallback");
    expect(fs.lstatSync(expectedFallbackDir).mode & 0o777).toBe(0o700);
  });

  it("refuses existing non-0700 dir for PASEO_MUX_HOOK_SOCKET and explicit socketPath without chmod, and accepts existing 0700 dir", async () => {
    const root = makeShortTmpDir();

    // 1. PASEO_MUX_HOOK_SOCKET pointing into an existing 0755 dir -> fail closed, mode untouched
    const overrideSharedDir = path.join(root, "override-755");
    fs.mkdirSync(overrideSharedDir, { mode: 0o755 });
    fs.chmodSync(overrideSharedDir, 0o755);
    const srvOverride755 = new HookDecisionServer({
      env: { PASEO_MUX_HOOK_SOCKET: path.join(overrideSharedDir, "s") },
      home: root,
      onRequest: () => {},
    });
    cleanupServers.push(srvOverride755);
    const resOverride755 = await srvOverride755.start();
    expect(resOverride755.ok).toBe(false);
    if (!resOverride755.ok) expect(resOverride755.reason).toBe("unsafe_socket_dir");
    expect(srvOverride755.isListening).toBe(false);
    expect(fs.lstatSync(overrideSharedDir).mode & 0o777).toBe(0o755);

    // 2. Explicit options.socketPath pointing into an existing 0755 dir -> fail closed, mode untouched
    const explicitSharedDir = path.join(root, "explicit-755");
    fs.mkdirSync(explicitSharedDir, { mode: 0o755 });
    fs.chmodSync(explicitSharedDir, 0o755);
    const srvExplicit755 = new HookDecisionServer({
      socketPath: path.join(explicitSharedDir, "s"),
      onRequest: () => {},
    });
    cleanupServers.push(srvExplicit755);
    const resExplicit755 = await srvExplicit755.start();
    expect(resExplicit755.ok).toBe(false);
    if (!resExplicit755.ok) expect(resExplicit755.reason).toBe("unsafe_socket_dir");
    expect(srvExplicit755.isListening).toBe(false);
    expect(fs.lstatSync(explicitSharedDir).mode & 0o777).toBe(0o755);

    // 3. PASEO_MUX_HOOK_SOCKET pointing into an existing 0700 dir -> succeeds
    const overridePrivateDir = path.join(root, "override-700");
    fs.mkdirSync(overridePrivateDir, { mode: 0o700 });
    fs.chmodSync(overridePrivateDir, 0o700);
    const srvOverride700 = new HookDecisionServer({
      env: { PASEO_MUX_HOOK_SOCKET: path.join(overridePrivateDir, "s") },
      home: root,
      onRequest: () => {},
    });
    cleanupServers.push(srvOverride700);
    const resOverride700 = await srvOverride700.start();
    expect(resOverride700.ok).toBe(true);
    if (resOverride700.ok) {
      expect(resOverride700.source).toBe("override");
      expect(fs.lstatSync(resOverride700.socketPath).mode & 0o777).toBe(0o600);
    }

    // 4. Explicit options.socketPath pointing into an existing 0700 dir -> succeeds
    const explicitPrivateDir = path.join(root, "explicit-700");
    fs.mkdirSync(explicitPrivateDir, { mode: 0o700 });
    fs.chmodSync(explicitPrivateDir, 0o700);
    const srvExplicit700 = new HookDecisionServer({
      socketPath: path.join(explicitPrivateDir, "s"),
      onRequest: () => {},
    });
    cleanupServers.push(srvExplicit700);
    const resExplicit700 = await srvExplicit700.start();
    expect(resExplicit700.ok).toBe(true);
    if (resExplicit700.ok) {
      expect(resExplicit700.source).toBe("explicit");
      expect(fs.lstatSync(resExplicit700.socketPath).mode & 0o777).toBe(0o600);
    }
  });

  it("refuses symlinked socket dir and UID-mismatched dir without listening", async () => {
    const root = makeShortTmpDir();
    const realTarget = path.join(root, "real-dir");
    fs.mkdirSync(realTarget, { mode: 0o700 });
    const stateBase = path.join(root, "xdg", "paseo-mux");
    fs.mkdirSync(stateBase, { recursive: true });
    const symlinkHookDir = path.join(stateBase, "hook");
    fs.symlinkSync(realTarget, symlinkHookDir);

    const srvSym = new HookDecisionServer({
      env: { XDG_STATE_HOME: path.join(root, "xdg") },
      home: root,
      onRequest: () => {},
    });
    cleanupServers.push(srvSym);
    const resSym = await srvSym.start();
    expect(resSym.ok).toBe(false);
    if (!resSym.ok) expect(resSym.reason).toBe("unsafe_socket_dir");
    expect(srvSym.isListening).toBe(false);

    // UID mismatch using getuid override
    const ownedDir = path.join(root, "owned-dir");
    fs.mkdirSync(ownedDir, { mode: 0o700 });
    const srvUid = new HookDecisionServer({
      socketPath: path.join(ownedDir, "s"),
      getuid: () => (process.getuid ? process.getuid() + 1 : 99999),
      onRequest: () => {},
    });
    cleanupServers.push(srvUid);
    const resUid = await srvUid.start();
    expect(resUid.ok).toBe(false);
    if (!resUid.ok) expect(resUid.reason).toBe("unsafe_socket_dir");
    expect(srvUid.isListening).toBe(false);
  });

  it("refuses symlinked socket path and regular file at socket path without unlinking them", async () => {
    const root = makeShortTmpDir();
    const dir = path.join(root, "hook");
    fs.mkdirSync(dir, { mode: 0o700 });

    // Regular file at socketPath
    const regularSock = path.join(dir, "s");
    fs.writeFileSync(regularSock, "precious-data\n");
    const srvFile = new HookDecisionServer({ socketPath: regularSock, onRequest: () => {} });
    cleanupServers.push(srvFile);
    const resFile = await srvFile.start();
    expect(resFile.ok).toBe(false);
    if (!resFile.ok) expect(resFile.reason).toBe("unsafe_socket_path");
    expect(fs.readFileSync(regularSock, "utf8")).toBe("precious-data\n");

    // Symlink at socketPath
    const externalFile = path.join(root, "outside.txt");
    fs.writeFileSync(externalFile, "untouched\n");
    fs.unlinkSync(regularSock);
    fs.symlinkSync(externalFile, regularSock);

    const srvSym = new HookDecisionServer({ socketPath: regularSock, onRequest: () => {} });
    cleanupServers.push(srvSym);
    const resSym = await srvSym.start();
    expect(resSym.ok).toBe(false);
    if (!resSym.ok) expect(resSym.reason).toBe("unsafe_socket_path");
    expect(fs.lstatSync(regularSock).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(externalFile, "utf8")).toBe("untouched\n");
  });

  it("cleans up a stale ECONNREFUSED socket and binds cleanly, while refusing to overwrite an active listening socket", async () => {
    const root = makeShortTmpDir();
    const dir = path.join(root, "hook");
    fs.mkdirSync(dir, { mode: 0o700 });
    const sockPath = path.join(dir, "s");

    // Create an active listener first.
    const activeListener = net.createServer();
    cleanupServers.push(activeListener);
    await new Promise<void>((resolve, reject) => {
      activeListener.once("error", reject);
      activeListener.listen({ path: sockPath }, () => resolve());
    });

    // Attempting to start HookDecisionServer on the active socket MUST fail closed without unlinking it.
    const competing = new HookDecisionServer({ socketPath: sockPath, onRequest: () => {} });
    cleanupServers.push(competing);
    const resActive = await competing.start();
    expect(resActive.ok).toBe(false);
    if (!resActive.ok) expect(resActive.reason).toBe("socket_in_use");
    expect(fs.lstatSync(sockPath).isSocket()).toBe(true);

    // Now create a stale Unix socket (close server while keeping the socket file via a second dir/socket).
    // Node's server.close() unlinks the socket path it created, so bind a dummy socket via python3 and exit without unlinking.
    await new Promise<void>((resolve) => activeListener.close(() => resolve()));
    execFileSync(
      "python3",
      ["-c", "import socket, sys; s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); s.bind(sys.argv[1]); s.listen(1); s.close()", sockPath],
    );
    expect(fs.lstatSync(sockPath).isSocket()).toBe(true);

    const fresh = new HookDecisionServer({
      socketPath: sockPath,
      onRequest: (_req, conn) => {
        void conn.send({ action: "fallback", reason: "ok_stale_recovered" });
      },
    });
    cleanupServers.push(fresh);
    const resStale = await fresh.start();
    expect(resStale.ok).toBe(true);

    const replyLine = await sendRawAndReadLine(
      sockPath,
      `${JSON.stringify({ v: 1, nonce: "n-stale", agent: "test-agent", event: "PermissionRequest" })}\n`,
    );
    expect(JSON.parse(replyLine)).toEqual({
      v: 1,
      nonce: "n-stale",
      action: "fallback",
      reason: "ok_stale_recovered",
    });
  });

  it("uses deterministic /tmp fallback when primary path exceeds 100 bytes and cleans up on stop()", async () => {
    const root = makeShortTmpDir("pmx-fb-");
    const longXdg = path.join(root, "x".repeat(85));
    const expectedStateBase = path.join(longXdg, "paseo-mux");
    const expectedFallbackDir = computeHookSocketFallbackDir(expectedStateBase);
    cleanupDirs.push(expectedFallbackDir);

    const server = new HookDecisionServer({
      env: { XDG_STATE_HOME: longXdg },
      home: root,
      onRequest: () => {},
    });
    cleanupServers.push(server);

    const started = await server.start();
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(started.source).toBe("fallback");
    expect(started.socketDir).toBe(expectedFallbackDir);
    expect(fs.lstatSync(expectedStateBase).isDirectory()).toBe(true);
    expect(fs.lstatSync(started.socketDir).mode & 0o777).toBe(0o700);
    expect(fs.lstatSync(started.socketPath).mode & 0o777).toBe(0o600);

    await server.stop();
    expect(fs.existsSync(started.socketPath)).toBe(false);
  });

  it("refuses symlinked stateBase on both primary and fallback paths when ensureStateBase is active", async () => {
    const root = makeShortTmpDir("pmx-sb-");
    const targetDir = path.join(root, "real-state");
    fs.mkdirSync(targetDir, { mode: 0o700 });

    // Primary path (<= 100 bytes) with symlinked stateBase
    const shortXdg = path.join(root, "x");
    fs.mkdirSync(shortXdg, { recursive: true });
    fs.symlinkSync(targetDir, path.join(shortXdg, "paseo-mux"));
    const primaryServer = new HookDecisionServer({
      env: { XDG_STATE_HOME: shortXdg },
      home: root,
      onRequest: () => {},
    });
    cleanupServers.push(primaryServer);
    const primaryStarted = await primaryServer.start();
    expect(primaryStarted.ok).toBe(false);
    if (!primaryStarted.ok) expect(primaryStarted.reason).toBe("unsafe_state_base");
    expect(primaryServer.isListening).toBe(false);

    // Fallback path (> 100 bytes) with symlinked stateBase
    const longXdg = path.join(root, "y".repeat(85));
    fs.mkdirSync(longXdg, { recursive: true });
    fs.symlinkSync(targetDir, path.join(longXdg, "paseo-mux"));

    const server = new HookDecisionServer({
      env: { XDG_STATE_HOME: longXdg },
      home: root,
      onRequest: () => {},
    });
    cleanupServers.push(server);

    const started = await server.start();
    expect(started.ok).toBe(false);
    if (!started.ok) expect(started.reason).toBe("unsafe_state_base");
    expect(server.isListening).toBe(false);
  });
});

describe("HookDecisionServer NDJSON v1 protocol & stop() fallback", () => {
  it("validates framing: malformed JSON, oversized >32KiB line, wrong v, missing nonce, missing agent/event, read timeout, and oversized >8KiB response", async () => {
    const root = makeShortTmpDir();
    const sockPath = path.join(root, "hook", "s");
    const sendErrors: Error[] = [];

    const server = new HookDecisionServer({
      socketPath: sockPath,
      requestReadTimeoutMs: 120,
      onRequest: async (req: HookWireRequest, conn: HookDecisionConnection) => {
        if (req.toolName === "OversizedReply") {
          try {
            await conn.send({
              action: "deny",
              requestId: "hook-approval:big",
              message: "m".repeat(MAX_HOOK_RESPONSE_BYTES + 100),
            });
          } catch (err) {
            sendErrors.push(err instanceof Error ? err : new Error(String(err)));
          }
          return;
        }
        await conn.send({ action: "allow", requestId: "hook-approval:ok" });
      },
    });
    cleanupServers.push(server);
    const started = await server.start();
    expect(started.ok).toBe(true);

    // 1. Malformed JSON
    const rMalformed = JSON.parse(await sendRawAndReadLine(sockPath, "{bad json\n"));
    expect(rMalformed).toEqual({ v: 1, nonce: "", action: "fallback", reason: "malformed_json" });

    // 2. Non-object JSON
    const rArray = JSON.parse(await sendRawAndReadLine(sockPath, "[1,2,3]\n"));
    expect(rArray).toEqual({ v: 1, nonce: "", action: "fallback", reason: "invalid_envelope" });

    // 3. Oversized request (> 32 KiB) with newline
    const oversizedWithNl = `${JSON.stringify({ v: 1, nonce: "big", agent: "a", event: "e", pad: "z".repeat(MAX_HOOK_REQUEST_BYTES + 10) })}\n`;
    expect(Buffer.byteLength(oversizedWithNl, "utf8")).toBeGreaterThan(MAX_HOOK_REQUEST_BYTES);
    const rOversized1 = JSON.parse(await sendRawAndReadLine(sockPath, oversizedWithNl));
    expect(rOversized1).toEqual({ v: 1, nonce: "", action: "fallback", reason: "request_too_large" });

    // 4. Oversized request (> 32 KiB) WITHOUT newline (rejected immediately without waiting for timeout)
    const oversizedNoNl = "x".repeat(MAX_HOOK_REQUEST_BYTES + 64);
    const rOversized2 = JSON.parse(await sendRawAndReadLine(sockPath, oversizedNoNl));
    expect(rOversized2).toEqual({ v: 1, nonce: "", action: "fallback", reason: "request_too_large" });

    // 5. Wrong protocol version
    const rWrongV = JSON.parse(
      await sendRawAndReadLine(sockPath, `${JSON.stringify({ v: 2, nonce: "n-v2", agent: "a", event: "e" })}\n`),
    );
    expect(rWrongV).toEqual({ v: 1, nonce: "n-v2", action: "fallback", reason: "unsupported_version" });

    // 6. Missing nonce
    const rNoNonce = JSON.parse(
      await sendRawAndReadLine(sockPath, `${JSON.stringify({ v: 1, agent: "a", event: "e" })}\n`),
    );
    expect(rNoNonce).toEqual({ v: 1, nonce: "", action: "fallback", reason: "invalid_nonce" });

    // 7. Missing agent / event
    const rNoEvent = JSON.parse(
      await sendRawAndReadLine(sockPath, `${JSON.stringify({ v: 1, nonce: "n-ev", agent: "a" })}\n`),
    );
    expect(rNoEvent).toEqual({ v: 1, nonce: "n-ev", action: "fallback", reason: "invalid_envelope" });

    // 8. Request read timeout (sends partial line without newline)
    const rTimeout = JSON.parse(await sendRawAndReadLine(sockPath, '{"v":1'));
    expect(rTimeout).toEqual({ v: 1, nonce: "", action: "fallback", reason: "read_timeout" });

    // 9. Oversized outbound response (> 8 KiB) fails closed with fallback + rejects send()
    const rBigReply = JSON.parse(
      await sendRawAndReadLine(
        sockPath,
        `${JSON.stringify({ v: 1, nonce: "n-big", agent: "a", event: "PermissionRequest", toolName: "OversizedReply" })}\n`,
      ),
    );
    expect(rBigReply).toEqual({ v: 1, nonce: "n-big", action: "fallback", reason: "response_too_large" });
    expect(sendErrors).toHaveLength(1);
    expect(sendErrors[0]!.message).toContain("exceeds");

    // 10. Valid request still works cleanly
    const rValid = JSON.parse(
      await sendRawAndReadLine(
        sockPath,
        `${JSON.stringify({ v: 1, nonce: "n-ok", agent: "a", event: "PermissionRequest", toolName: "Bash" })}\n`,
      ),
    );
    expect(rValid).toEqual({ v: 1, nonce: "n-ok", action: "allow", requestId: "hook-approval:ok" });
  });

  it("server.stop() immediately sends fallback/server_stopping to all waiting sockets before closing and unlinks the socket", async () => {
    const root = makeShortTmpDir();
    const sockPath = path.join(root, "hook", "s");
    let received = 0;
    let bothArrived!: () => void;
    const arrivedPromise = new Promise<void>((resolve) => {
      bothArrived = resolve;
    });

    const server = new HookDecisionServer({
      socketPath: sockPath,
      onRequest: () => {
        received += 1;
        if (received === 2) bothArrived();
        // Deliberately leave connections waiting without replying.
      },
    });
    cleanupServers.push(server);
    expect((await server.start()).ok).toBe(true);

    const c1 = openWaitingClient(sockPath, { v: 1, nonce: "wait-1", agent: "a", event: "PermissionRequest" });
    const c2 = openWaitingClient(sockPath, { v: 1, nonce: "wait-2", agent: "a", event: "PermissionRequest" });

    await arrivedPromise;
    expect(server.activeConnectionCount).toBe(2);

    await server.stop();

    const [reply1, reply2] = await Promise.all([c1.replyPromise, c2.replyPromise]);
    expect(JSON.parse(reply1)).toEqual({
      v: 1,
      nonce: "wait-1",
      action: "fallback",
      reason: "server_stopping",
    });
    expect(JSON.parse(reply2)).toEqual({
      v: 1,
      nonce: "wait-2",
      action: "fallback",
      reason: "server_stopping",
    });
    expect(fs.existsSync(sockPath)).toBe(false);
    expect(server.isListening).toBe(false);
  });
});
