import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createPiInputCompanion } from "../harness-extension/pi.js";
import { COMPANION_SHA256 } from "../server/harness/pi/companion-hash.js";
import { abortPi, configurePi, defaultSocketBases, inspectPiInput, piInputReachable, procEnvironSocketBases, steerPiInput, submitPiInput } from "../server/harness/pi/input.js";
import { cleanupPi, FakePi, REF, startPi, tempBase, waitFor } from "./pi-fake.js";

const execFileAsync = promisify(execFile);
const COMPANION_MODULE_URL = pathToFileURL(fileURLToPath(new URL("../harness-extension/pi.ts", import.meta.url))).href;

/**
 * Create a writable base directory whose `<dir>/pi-input-<pid>/sock` exceeds 300 bytes while keeping every path
 * component <= 60 bytes (well under NAME_MAX=255 and PATH_MAX=1024). Exceeds both Linux's 108-byte `sun_path` limit
 * and macOS/BSD's 255-byte `SOCK_MAXADDRLEN` variable-length `sockaddr_un` limit (supported since libuv 1.53 / Node 26).
 */
async function tooLongSocketBase(root: string, fill: string): Promise<string> {
  const dir = path.join(root, ...Array.from({ length: 5 }, (_, i) => `${fill}${i}`.repeat(30)));
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

/**
 * Create a real unlistening Unix domain socket file on disk (like a process that crashed or was SIGKILLed),
 * by binding in a short-lived child process that exits via `process.exit(0)` without calling `server.close()`.
 */
async function createDeadSocket(socketPath: string): Promise<void> {
  const script = `
    const fs = require("node:fs");
    const net = require("node:net");
    const s = net.createServer();
    s.listen(process.argv[1], () => {
      fs.chmodSync(process.argv[1], 0o600);
      process.exit(0);
    });
  `;
  await execFileAsync(process.execPath, ["-e", script, socketPath]);
}

afterEach(cleanupPi);
const pid = process.pid;

function raw(socket: string, payload: string): Promise<string> {
  return new Promise((resolve) => {
    const connection = net.createConnection({ path: socket });
    let buffer = "";
    connection.setEncoding("utf8");
    connection.on("connect", () => connection.write(payload));
    connection.on("data", (chunk) => { buffer += chunk; });
    connection.on("error", () => {});
    connection.on("close", () => resolve(buffer));
  });
}

/** A hand-rolled endpoint for replies the real companion would never send. */
async function fakeEndpoint(respond: (request: Record<string, unknown>) => Record<string, unknown> | null) {
  const base = await tempBase();
  const directory = path.join(base, `pi-input-${pid}`);
  await fs.mkdir(directory, { mode: 0o700 });
  const socket = path.join(directory, "sock");
  let requests = 0;
  const open = new Set<net.Socket>();
  const server = net.createServer((connection) => {
    open.add(connection);
    connection.once("data", (chunk) => {
      requests++;
      const reply = respond(JSON.parse(chunk.toString()) as Record<string, unknown>);
      if (reply) connection.end(`${JSON.stringify(reply)}\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  await fs.chmod(socket, 0o600);
  return {
    deps: { socketBases: [base], processIdentity: async () => "fixture", timeoutMs: 80 },
    requests: () => requests,
    close: () => { for (const connection of open) connection.destroy(); server.close(); },
  };
}

describe("Pi input companion: activation and handshake", () => {
  it("stays inert outside a backend-managed TUI", async () => {
    for (const options of [
      { env: {} },
      { env: { HC_TERMINAL_ID: "   " } },
      { env: { REX_BLOCK: "" } },
      { env: { TMUX_PANE: "" } },
      { env: { HERDR_ENV: "1" } },
      { env: { HERDR_PANE_ID: "p" } },
    ]) {
      const started = await startPi(options);
      await expect(fs.stat(started.directory)).rejects.toThrow();
      await cleanupPi();
    }
    for (const mode of ["rpc", "json", "print"] as const) {
      const started = await startPi({}, (pi) => { pi.mode = mode; });
      await expect(fs.stat(started.directory)).rejects.toThrow();
      await cleanupPi();
    }
  });

  it("activates independently for each active backend env var (HC_TERMINAL_ID, REX_BLOCK, TMUX_PANE) and legacy HERDR", async () => {
    const cases: Array<{ env: Record<string, string>; expectedPaneId: string }> = [
      { env: { HC_TERMINAL_ID: "t7" }, expectedPaneId: "t7" },
      { env: { REX_BLOCK: "block:b-42" }, expectedPaneId: "block:b-42" },
      { env: { TMUX_PANE: "%12" }, expectedPaneId: "%12" },
      { env: { PASEO_MUX_TMUX_PANE: "%19" }, expectedPaneId: "%19" },
      { env: { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1" }, expectedPaneId: "w1:p1" },
    ];
    for (const { env, expectedPaneId } of cases) {
      const started = await startPi({ env });
      const live = await started.connect();
      expect(live).toMatchObject({ pid, paneId: expectedPaneId, leafId: "leaf-1", idle: true });
      await cleanupPi();
    }
  });

  it("binds a private socket and reports identity and readiness without draft bytes", async () => {
    const started = await startPi();
    const live = await started.connect();
    expect((await fs.lstat(started.directory)).mode & 0o777).toBe(0o700);
    expect((await fs.lstat(started.socket)).mode & 0o777).toBe(0o600);
    expect(live).toMatchObject({ pid, paneId: "t1", leafId: "leaf-1", idle: true });
    expect(live.instanceId).toMatch(new RegExp(`^${pid}@fixture\\|[0-9a-f-]+\\.\\d+$`));

    started.pi.draft = "secret draft text";
    const line = await raw(started.socket, `${JSON.stringify({ v: 1, op: "inspect", nonce: "n", pid, ref: REF })}\n`);
    expect(line).not.toContain("secret draft");
    expect(JSON.parse(line)).toMatchObject({
      type: "inspected", v: 1, nonce: "n", companionSha256: COMPANION_SHA256, hasDraft: true, hasPendingMessages: false,
      sessionFile: REF.value, sessionId: started.pi.sessionId, model: "anthropic/claude-x", thinkingLevel: "medium", generation: 1,
    });
  });

  it("accepts the exact session id and refuses any other session", async () => {
    const started = await startPi();
    await started.connect();
    await expect(inspectPiInput(pid, { kind: "id", value: started.pi.sessionId }, undefined, started.deps)).resolves.toMatchObject({ pid });
    for (const ref of [{ kind: "id" as const, value: "0199" }, { kind: "path" as const, value: "/tmp/other.jsonl" }]) {
      await expect(inspectPiInput(pid, ref, undefined, started.deps)).rejects.toThrow(/session changed/);
    }
  });

  it("finds the socket through a later location when the first one is already taken", async () => {
    const [first, second] = [await tempBase(), await tempBase()];
    const existingDir = path.join(first, `pi-input-${pid}`);
    await fs.mkdir(existingDir, { mode: 0o700 });
    await fs.writeFile(path.join(existingDir, "keep.txt"), "unrelated");
    const started = await startPi({ socketBases: [first, second] });
    await expect(started.connect()).resolves.toMatchObject({ pid });
    expect((await fs.stat(path.join(second, `pi-input-${pid}`, "sock"))).isSocket()).toBe(true);
    // The non-empty directory it did not create is left alone.
    expect(await fs.readFile(path.join(existingDir, "keep.txt"), "utf8")).toBe("unrelated");
  });

  it("recovers a stale empty or dead-socket directory on reused PID without clobbering live sockets or following symlinks", async () => {
    // 1. Stale empty private directory (e.g. crash after mkdir or after unlink before rmdir) is recovered in place.
    const emptyBase = await tempBase();
    await fs.mkdir(path.join(emptyBase, `pi-input-${pid}`), { mode: 0o700 });
    const recoveredEmpty = await startPi({ socketBases: [emptyBase] });
    await expect(recoveredEmpty.connect()).resolves.toMatchObject({ pid, paneId: "t1" });
    expect((await fs.stat(path.join(emptyBase, `pi-input-${pid}`, "sock"))).isSocket()).toBe(true);
    expect(recoveredEmpty.pi.notifications).toEqual([]);
    await cleanupPi();

    // 2. Stale private directory containing an unlistening (dead) socket is recovered in place.
    const deadBase = await tempBase();
    const deadDir = path.join(deadBase, `pi-input-${pid}`);
    await fs.mkdir(deadDir, { mode: 0o700 });
    const deadSock = path.join(deadDir, "sock");
    await createDeadSocket(deadSock);
    expect((await fs.lstat(deadSock)).isSocket()).toBe(true);
    const recoveredDead = await startPi({ socketBases: [deadBase] });
    await expect(recoveredDead.connect()).resolves.toMatchObject({ pid, paneId: "t1" });
    expect((await fs.stat(deadSock)).isSocket()).toBe(true);
    expect(recoveredDead.pi.notifications).toEqual([]);
    await cleanupPi();

    // 3. Live socket in the first base is never clobbered; companion falls back to the second base.
    const [liveBase, fallbackBase] = [await tempBase(), await tempBase()];
    const liveDir = path.join(liveBase, `pi-input-${pid}`);
    await fs.mkdir(liveDir, { mode: 0o700 });
    const liveSock = path.join(liveDir, "sock");
    const liveServer = net.createServer((conn) => {
      conn.on("error", () => conn.destroy());
      conn.once("data", () => conn.end("alive\n"));
    });
    await new Promise<void>((resolve) => liveServer.listen(liveSock, resolve));
    await fs.chmod(liveSock, 0o600);
    try {
      const started = await startPi({ socketBases: [liveBase, fallbackBase] });
      const fallbackDeps = { ...started.deps, socketBases: [fallbackBase] };
      await waitFor(() => piInputReachable(pid, fallbackDeps));
      await expect(inspectPiInput(pid, REF, undefined, fallbackDeps)).resolves.toMatchObject({ pid, paneId: "t1" });
      expect((await fs.stat(path.join(fallbackBase, `pi-input-${pid}`, "sock"))).isSocket()).toBe(true);
      expect(await raw(liveSock, "ping\n")).toBe("alive\n");
    } finally {
      liveServer.close();
      await cleanupPi();
    }

    // 4. Symlinked directory, symlinked sock, and loose-permission (0755) directory are never removed or followed.
    const victimRoot = await tempBase();
    const victimDir = path.join(victimRoot, "victim-dir");
    await fs.mkdir(victimDir, { mode: 0o700 });
    const victimFile = path.join(victimDir, "precious.txt");
    await fs.writeFile(victimFile, "do-not-delete");

    const symDirBase = await tempBase();
    await fs.symlink(victimDir, path.join(symDirBase, `pi-input-${pid}`));

    const symSockBase = await tempBase();
    const symSockDir = path.join(symSockBase, `pi-input-${pid}`);
    await fs.mkdir(symSockDir, { mode: 0o700 });
    await fs.symlink(victimFile, path.join(symSockDir, "sock"));

    const looseBase = await tempBase();
    await fs.mkdir(path.join(looseBase, `pi-input-${pid}`), { mode: 0o755 });
    await fs.chmod(path.join(looseBase, `pi-input-${pid}`), 0o755);

    const safeBase = await tempBase();
    const started = await startPi({ socketBases: [symDirBase, symSockBase, looseBase, safeBase] });
    await expect(started.connect()).resolves.toMatchObject({ pid, paneId: "t1" });
    expect((await fs.stat(path.join(safeBase, `pi-input-${pid}`, "sock"))).isSocket()).toBe(true);
    expect((await fs.lstat(path.join(symDirBase, `pi-input-${pid}`))).isSymbolicLink()).toBe(true);
    expect((await fs.lstat(path.join(symSockDir, "sock"))).isSymbolicLink()).toBe(true);
    expect((await fs.lstat(path.join(looseBase, `pi-input-${pid}`))).isDirectory()).toBe(true);
    expect(await fs.readFile(victimFile, "utf8")).toBe("do-not-delete");
  });

  it("falls back to the next socket base on async server.listen error (e.g. socket path exceeding sun_path limit)", async () => {
    const root = await tempBase();
    const tooLong = await tooLongSocketBase(root, "a");
    expect(Buffer.byteLength(path.join(tooLong, `pi-input-${pid}`, "sock"))).toBeGreaterThan(260);
    const fallback = await tempBase();
    const started = await startPi({ socketBases: [tooLong, fallback] });
    await expect(started.connect()).resolves.toMatchObject({ pid, paneId: "t1" });
    expect((await fs.stat(path.join(fallback, `pi-input-${pid}`, "sock"))).isSocket()).toBe(true);
    // The directory created under the failed first base is cleaned up.
    await expect(fs.stat(path.join(tooLong, `pi-input-${pid}`))).rejects.toThrow();
    expect(started.pi.notifications).toEqual([]);
  });

  it("warns once when all candidate socket bases fail asynchronously", async () => {
    const root = await tempBase();
    const tooLong = await tooLongSocketBase(root, "x");
    expect(Buffer.byteLength(path.join(tooLong, `pi-input-${pid}`, "sock"))).toBeGreaterThan(260);
    const started = await startPi({ socketBases: [tooLong] });
    await waitFor(() => started.pi.notifications.length > 0);
    expect(started.pi.notifications).toHaveLength(1);
    expect(started.pi.notifications[0]?.type).toBe("warning");
    await expect(fs.stat(path.join(tooLong, `pi-input-${pid}`))).rejects.toThrow();
  });

  it("prefers $XDG_RUNTIME_DIR, then os.tmpdir(), before /tmp in both companion and server socketBases", async () => {
    expect(defaultSocketBases({ XDG_RUNTIME_DIR: "/run/user/1000" }, "/var/folders/x/T")).toEqual(["/run/user/1000", "/var/folders/x/T", "/tmp"]);
    expect(defaultSocketBases({ XDG_RUNTIME_DIR: "relative/path" }, "/var/folders/x/T")).toEqual(["/var/folders/x/T", "/tmp"]);
    expect(defaultSocketBases({}, "/var/folders/x/T")).toEqual(["/var/folders/x/T", "/tmp"]);
    expect(defaultSocketBases({}, "/tmp")).toEqual(["/tmp"]);
    expect(defaultSocketBases({ TMPDIR: "/var/tmp/me/" })).toEqual(["/var/tmp/me", "/tmp"]);

    // 1. $XDG_RUNTIME_DIR wins over TMPDIR and /tmp.
    const xdg = await tempBase();
    const tmp = await tempBase();
    const piXdg = new FakePi();
    const xdgEnv = { HC_TERMINAL_ID: "t9", XDG_RUNTIME_DIR: xdg, TMPDIR: tmp };
    createPiInputCompanion({ env: xdgEnv, evidenceMs: 120, holdMs: 500, settleMs: 200 })(piXdg.api);
    piXdg.emit("session_start", { reason: "startup" });
    try {
      const deps = { socketBases: defaultSocketBases(xdgEnv), processIdentity: async (p: number) => `${p}@xdg` };
      await waitFor(() => piInputReachable(pid, deps));
      expect((await fs.stat(path.join(xdg, `pi-input-${pid}`, "sock"))).isSocket()).toBe(true);
      await expect(inspectPiInput(pid, REF, undefined, deps)).resolves.toMatchObject({ pid, paneId: "t9" });
    } finally {
      piXdg.emit("session_shutdown", { reason: "quit" });
    }

    // 2. Without $XDG_RUNTIME_DIR, per-user TMPDIR / os.tmpdir() wins over /tmp and aligns with server discovery.
    const piTmp = new FakePi();
    const tmpEnv = { HC_TERMINAL_ID: "t10", TMPDIR: tmp };
    createPiInputCompanion({ env: tmpEnv, evidenceMs: 120, holdMs: 500, settleMs: 200 })(piTmp.api);
    piTmp.emit("session_start", { reason: "startup" });
    try {
      const deps = { socketBases: defaultSocketBases(tmpEnv), processIdentity: async (p: number) => `${p}@tmp` };
      await waitFor(() => piInputReachable(pid, deps));
      expect((await fs.stat(path.join(tmp, `pi-input-${pid}`, "sock"))).isSocket()).toBe(true);
      await expect(inspectPiInput(pid, REF, undefined, deps)).resolves.toMatchObject({ pid, paneId: "t10" });
    } finally {
      piTmp.emit("session_shutdown", { reason: "quit" });
    }
  });

  it("finds the companion in Pi's own $XDG_RUNTIME_DIR when the daemon's environment lacks it", async () => {
    const xdg = await tempBase();
    const daemonBase = await tempBase();
    const pi = new FakePi();
    createPiInputCompanion({ env: { HC_TERMINAL_ID: "t9", XDG_RUNTIME_DIR: xdg }, evidenceMs: 120, holdMs: 500, settleMs: 200 })(pi.api);
    pi.emit("session_start", { reason: "startup" });
    try {
      await waitFor(async () => (await fs.stat(path.join(xdg, `pi-input-${pid}`, "sock")).catch(() => null))?.isSocket() === true);
      const processIdentity = async (p: number) => `${p}@xdg`;
      // The daemon's own bases miss Pi's XDG dir: without Pi's environment it cannot reach the companion.
      expect(await piInputReachable(pid, { socketBases: [daemonBase], processIdentity })).toBe(false);
      const deps = { socketBases: [daemonBase], processSocketBases: async () => [xdg], processIdentity };
      expect(await piInputReachable(pid, deps)).toBe(true);
      await expect(inspectPiInput(pid, REF, undefined, deps)).resolves.toMatchObject({ pid, paneId: "t9" });
      // A failing environment lookup degrades to the daemon's own bases.
      expect(await piInputReachable(pid, { socketBases: [xdg], processSocketBases: async () => { throw new Error("EACCES"); }, processIdentity })).toBe(true);
    } finally {
      pi.emit("session_shutdown", { reason: "quit" });
    }
  });

  it("derives Pi's socket bases from /proc/<pid>/environ like the companion does", async () => {
    const environ = (vars: string[]) => async () => Buffer.from(`${vars.join("\0")}\0`);
    expect(await procEnvironSocketBases(42, environ(["XDG_RUNTIME_DIR=/run/user/1000", "TMPDIR=/var/tmp/me", "A=b=c"])))
      .toEqual(["/run/user/1000", "/var/tmp/me", "/tmp"]);
    expect(await procEnvironSocketBases(42, environ(["XDG_RUNTIME_DIR=relative", "TMP=/scratch"]))).toEqual(["/scratch", "/tmp"]);
    expect(await procEnvironSocketBases(42, environ([]))).toEqual(["/tmp"]);
    expect(await procEnvironSocketBases(42, async () => { throw new Error("EACCES"); })).toEqual([]);
    expect(await procEnvironSocketBases(-1, environ(["XDG_RUNTIME_DIR=/run/user/1000"]))).toEqual([]);
  });

  it("cleans up socket and directory on process exit and SIGTERM without leaking listeners or breaking host signal handlers", async () => {
    // 1. Shutdown detaches exit/SIGTERM/SIGINT listeners cleanly (no listener leak across sessions).
    const before = {
      exit: process.listenerCount("exit"),
      sigterm: process.listenerCount("SIGTERM"),
      sigint: process.listenerCount("SIGINT"),
    };
    const started = await startPi();
    await started.connect();
    expect(process.listenerCount("exit")).toBe(before.exit + 1);
    expect(process.listenerCount("SIGTERM")).toBe(before.sigterm + 1);
    expect(process.listenerCount("SIGINT")).toBe(before.sigint + 1);

    // 2. When the host/Pi has its own SIGINT listener, emitting SIGINT must not tear down the companion or re-raise.
    let hostSigintCalls = 0;
    const hostSigint = () => { hostSigintCalls++; };
    process.on("SIGINT", hostSigint);
    try {
      process.emit("SIGINT");
      expect(hostSigintCalls).toBe(1);
      expect(await piInputReachable(pid, started.deps)).toBe(true);
    } finally {
      process.off("SIGINT", hostSigint);
    }

    await cleanupPi();
    expect(process.listenerCount("exit")).toBe(before.exit);
    expect(process.listenerCount("SIGTERM")).toBe(before.sigterm);
    expect(process.listenerCount("SIGINT")).toBe(before.sigint);

    // 3. Real child process: process.exit(0) without session_shutdown cleans up via the exit handler,
    //    and SIGTERM without another handler cleans up and terminates with signal SIGTERM (not swallowed).
    const runChild = async (mode: "exit" | "sigterm" | "sigint") => {
      const base = await tempBase();
      const childScript = `
        const fs = require("node:fs");
        const path = require("node:path");
        (async () => {
          const { createPiInputCompanion } = await import(${JSON.stringify(COMPANION_MODULE_URL)});
          const handlers = new Map();
          const ctx = {
            mode: "tui",
            ui: { getEditorText: () => "", notify: () => {} },
            sessionManager: { getSessionFile: () => "/tmp/s.jsonl", getSessionId: () => "s1", getLeafId: () => "l1" },
            modelRegistry: { getAvailable: () => [], find: () => undefined, hasConfiguredAuth: () => true },
            model: undefined,
            isIdle: () => true,
            hasPendingMessages: () => false,
            abort: () => {},
          };
          const api = {
            on: (e, h) => handlers.set(e, [...(handlers.get(e) ?? []), h]),
            sendUserMessage: () => {},
            setModel: async () => true,
            getThinkingLevel: () => "off",
            setThinkingLevel: () => {},
          };
          createPiInputCompanion({ socketBases: [process.argv[1]], env: { HC_TERMINAL_ID: "t1" } })(api);
          for (const h of handlers.get("session_start") ?? []) h({ reason: "startup" }, ctx);
          const sock = path.join(process.argv[1], "pi-input-" + process.pid, "sock");
          const waitReady = setInterval(() => {
            if (fs.existsSync(sock)) {
              clearInterval(waitReady);
              process.stdout.write("READY:" + process.pid + "\\n");
              if (process.argv[2] === "exit") process.exit(0);
            }
          }, 10);
          setInterval(() => {}, 1000);
        })();
      `;
      const child = spawn(process.execPath, ["--experimental-strip-types", "-e", childScript, base, mode], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });
      let childPid = 0;
      await new Promise<void>((resolve, reject) => {
        let out = "";
        let err = "";
        child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString(); });
        child.stdout.on("data", (chunk: Buffer) => {
          out += chunk.toString();
          const match = out.match(/READY:(\d+)\n/);
          if (match) {
            childPid = Number(match[1]);
            resolve();
          }
        });
        void exitPromise.then(({ code, signal }) => {
          if (!childPid) reject(new Error(`child exited before READY (code=${code}, signal=${signal}, err=${err})`));
        });
      });
      const childDir = path.join(base, `pi-input-${childPid}`);
      if (mode === "sigterm") child.kill("SIGTERM");
      if (mode === "sigint") child.kill("SIGINT");
      const outcome = await exitPromise;
      await expect(fs.stat(childDir)).rejects.toThrow();
      return outcome;
    };

    expect(await runChild("exit")).toEqual({ code: 0, signal: null });
    expect(await runChild("sigterm")).toEqual({ code: null, signal: "SIGTERM" });
    expect(await runChild("sigint")).toEqual({ code: null, signal: "SIGINT" });
  });

  it("rejects insecure and symlinked endpoints", async () => {
    const started = await startPi();
    await started.connect();
    await fs.chmod(started.directory, 0o755);
    expect(await piInputReachable(pid, started.deps)).toBe(false);
    await fs.chmod(started.directory, 0o700);
    await fs.chmod(started.socket, 0o666);
    expect(await piInputReachable(pid, started.deps)).toBe(false);
    await fs.chmod(started.socket, 0o600);

    const linked = await tempBase();
    await fs.symlink(started.directory, path.join(linked, `pi-input-${pid}`));
    const deps = { ...started.deps, socketBases: [linked] };
    expect(await piInputReachable(pid, deps)).toBe(false);
    await expect(inspectPiInput(pid, REF, undefined, deps)).rejects.toThrow(/read-only/);
  });

  it("rejects a companion running different code", async () => {
    const endpoint = await fakeEndpoint((request) => ({ v: 1, nonce: request.nonce, pid, instanceId: "old.1", companionSha256: "0".repeat(64),
      type: "inspected", mode: "tui", sessionFile: REF.value, idle: true, leafId: null }));
    await expect(inspectPiInput(pid, REF, undefined, endpoint.deps)).rejects.toThrow(/differs from this plugin/);
    endpoint.close();
  });

  it("bounds request frames and rejects bad requests", async () => {
    const started = await startPi();
    await started.connect();
    expect(await raw(started.socket, "x".repeat(1024 * 1024 + 10))).toBe("");
    expect(await raw(started.socket, "not json\n")).toContain("bad_request");
    expect(await raw(started.socket, `${JSON.stringify({ v: 1, op: "approval.resolve", nonce: "n", pid, ref: REF })}\n`)).toContain("bad_request");
    expect(started.pi.sent).toEqual([]);
  });
});

describe("Pi input companion: submit", () => {
  it("accepts only after Pi records the exact user message, with expansion off", async () => {
    const started = await startPi();
    const { instanceId } = await started.connect();
    await expect(submitPiInput(pid, REF, instanceId, "/not-a-command\nsecond line", undefined, started.deps)).resolves.toEqual({ type: "accepted" });
    expect(started.pi.sent).toEqual([{ text: "/not-a-command\nsecond line", options: { expandPromptTemplates: false } }]);
  });

  it("refuses, without sending, whenever Pi is not ready", async () => {
    const started = await startPi();
    const { instanceId } = await started.connect();
    const cases: [() => void, () => void, RegExp][] = [
      [() => { started.pi.idle = false; }, () => { started.pi.idle = true; }, /working/],
      [() => { started.pi.pending = true; }, () => { started.pi.pending = false; }, /queued/],
      [() => { started.pi.draft = "typing"; }, () => { started.pi.draft = ""; }, /draft/],
      [() => started.pi.emit("ui_prompt_start"), () => started.pi.emit("ui_prompt_end"), /dialog/],
      [() => { started.pi.authed.delete("anthropic"); }, () => { started.pi.authed.add("anthropic"); }, /credentials/],
    ];
    for (const [arrange, restore, message] of cases) {
      arrange();
      await expect(submitPiInput(pid, REF, instanceId, "hi", undefined, started.deps))
        .resolves.toMatchObject({ type: "rejected", message: expect.stringMatching(message) });
      restore();
    }
    await expect(submitPiInput(pid, { kind: "path", value: "/tmp/other.jsonl" }, instanceId, "hi", undefined, started.deps))
      .resolves.toMatchObject({ type: "rejected" });
    await expect(submitPiInput(pid, REF, `${pid}@fixture|wrong.1`, "hi", undefined, started.deps)).resolves.toMatchObject({ type: "rejected" });
    await expect(submitPiInput(pid, REF, instanceId, "hi", undefined, { ...started.deps, processIdentity: async () => "reused" }))
      .resolves.toMatchObject({ type: "rejected", message: expect.stringMatching(/replaced/) });
    expect(started.pi.sent).toEqual([]);
  });

  it("reports uncertainty when an input handler consumes the prompt, never resends, and blocks the next one", async () => {
    const started = await startPi();
    const { instanceId } = await started.connect();
    started.pi.onSend = () => {};
    await expect(submitPiInput(pid, REF, instanceId, "one", undefined, started.deps)).resolves.toMatchObject({ type: "uncertain" });
    await expect(submitPiInput(pid, REF, instanceId, "two", undefined, started.deps))
      .resolves.toMatchObject({ type: "rejected", message: expect.stringMatching(/not been confirmed/) });
    await expect(configurePi(pid, REF, instanceId, { thinkingLevel: "high" }, undefined, started.deps))
      .resolves.toMatchObject({ type: "rejected", code: "admission_pending" });
    expect(started.pi.sent.map((item) => item.text)).toEqual(["one"]);
    // The hold expires.
    await new Promise((resolve) => setTimeout(resolve, 520));
    started.pi.onSend = () => setImmediate(() => started.pi.emit("message_start", { message: { role: "user", content: "three" } }));
    await expect(submitPiInput(pid, REF, instanceId, "three", undefined, started.deps)).resolves.toEqual({ type: "accepted" });
  });

  it("is uncertain when Pi records different text or the handoff throws", async () => {
    const started = await startPi();
    const { instanceId } = await started.connect();
    started.pi.onSend = () => setImmediate(() => started.pi.emit("message_start", { message: { role: "user", content: "rewritten" } }));
    await expect(submitPiInput(pid, REF, instanceId, "original", undefined, started.deps)).resolves.toMatchObject({ type: "uncertain" });
    started.pi.onSend = () => { throw new Error("boom"); };
    await expect(submitPiInput(pid, REF, instanceId, "again", undefined, started.deps)).resolves.toMatchObject({ type: "uncertain" });
    expect(started.pi.sent).toHaveLength(2);
  });

  it("serializes concurrent submits", async () => {
    const started = await startPi();
    const { instanceId } = await started.connect();
    // As in Pi, an admitted prompt leaves the session busy.
    started.pi.onSend = (text) => setImmediate(() => {
      started.pi.idle = false;
      started.pi.emit("message_start", { message: { role: "user", content: text } });
    });
    const results = await Promise.all(["a", "b"].map((text) => submitPiInput(pid, REF, instanceId, text, undefined, started.deps)));
    expect(results.map((result) => result.type).sort()).toEqual(["accepted", "rejected"]);
    expect(started.pi.sent).toHaveLength(1);
  });

  it("is uncertain after a client timeout or a malformed reply, with one request only", async () => {
    for (const respond of [() => null, () => ({ type: "accepted" })]) {
      const endpoint = await fakeEndpoint(respond);
      await expect(submitPiInput(pid, REF, "fixture|a.1", "hi", undefined, endpoint.deps)).resolves.toMatchObject({ type: "uncertain" });
      await expect(configurePi(pid, REF, "fixture|a.1", { thinkingLevel: "low" }, undefined, endpoint.deps)).resolves.toMatchObject({ type: "uncertain" });
      await expect(abortPi(pid, REF, "fixture|a.1", undefined, endpoint.deps)).resolves.toMatchObject({ type: "uncertain" });
      expect(endpoint.requests()).toBe(3);
      endpoint.close();
    }
  });

  it("is a definite rejection when nothing could be written", async () => {
    const deps = { socketBases: [await tempBase()], processIdentity: async () => "fixture" };
    await expect(submitPiInput(pid, REF, "fixture|a.1", "hi", undefined, deps)).resolves.toMatchObject({ type: "rejected" });
    await expect(abortPi(pid, REF, "fixture|a.1", undefined, deps)).resolves.toMatchObject({ type: "rejected" });
  });
});

describe("Pi input companion: Stop", () => {
  it("does nothing when idle", async () => {
    const started = await startPi();
    const { instanceId } = await started.connect();
    await expect(abortPi(pid, REF, instanceId, undefined, started.deps)).resolves.toEqual({ type: "idle" });
    expect(started.pi.aborts).toBe(0);
  });

  it("aborts running work and says whether it settled", async () => {
    const started = await startPi();
    const { instanceId } = await started.connect();
    started.pi.idle = false;
    started.pi.emit("ui_prompt_start");
    await expect(abortPi(pid, REF, instanceId, undefined, started.deps)).resolves.toEqual({ type: "stopped" });
    started.pi.idle = false;
    started.pi.onAbort = () => {};
    await expect(abortPi(pid, REF, instanceId, undefined, started.deps)).resolves.toEqual({ type: "requested" });
    expect(started.pi.aborts).toBe(2);
  });

  it("waits for a prompt in preflight to start before aborting it", async () => {
    const started = await startPi();
    const { instanceId } = await started.connect();
    started.pi.onSend = () => setTimeout(() => { started.pi.idle = false; started.pi.emit("agent_start"); }, 60);
    const submit = submitPiInput(pid, REF, instanceId, "slow", undefined, started.deps);
    await waitFor(() => started.pi.sent.length === 1);
    await expect(abortPi(pid, REF, instanceId, undefined, started.deps)).resolves.toEqual({ type: "stopped" });
    expect(started.pi.aborts).toBe(1);
    await expect(submit).resolves.toMatchObject({ type: "uncertain" });
  });

  it("refuses a Stop for another session", async () => {
    const started = await startPi();
    const { instanceId } = await started.connect();
    started.pi.idle = false;
    await expect(abortPi(pid, { kind: "id", value: "someone-else" }, instanceId, undefined, started.deps)).resolves.toMatchObject({ type: "rejected" });
    expect(started.pi.aborts).toBe(0);
  });
});

describe("Pi input companion: generations", () => {
  it("removes the endpoint on shutdown and invalidates old identities after every replacement", async () => {
    const started = await startPi();
    let previous = (await started.connect()).instanceId;
    for (const reason of ["reload", "new", "resume", "fork"] as const) {
      started.pi.emit("session_shutdown", { reason });
      await expect(fs.stat(started.directory)).rejects.toThrow();
      await expect(submitPiInput(pid, REF, previous, "old", undefined, started.deps)).resolves.toMatchObject({ type: "rejected" });
      started.pi.emit("session_start", { reason });
      const next = (await started.connect()).instanceId;
      expect(next).not.toBe(previous);
      await expect(submitPiInput(pid, REF, previous, "old", undefined, started.deps))
        .resolves.toMatchObject({ type: "rejected", message: expect.stringMatching(/instance changed/) });
      previous = next;
    }
    expect(started.pi.sent).toEqual([]);
  });

  it("answers a pending submit as uncertain when the session is replaced", async () => {
    const started = await startPi({ evidenceMs: 2000 });
    const { instanceId } = await started.connect();
    started.pi.onSend = () => {};
    const submit = submitPiInput(pid, REF, instanceId, "pending", undefined, started.deps);
    await waitFor(() => started.pi.sent.length === 1);
    started.pi.emit("session_shutdown", { reason: "new" });
    await expect(submit).resolves.toMatchObject({ type: "uncertain" });
  });

  it("ignores a prior run's agent_settled before this admission sees agent_start", async () => {
    const started = await startPi({ evidenceMs: 2000 });
    const { instanceId } = await started.connect();
    started.pi.onSend = () => {};
    const first = submitPiInput(pid, REF, instanceId, "queued after prior settle", undefined, started.deps);
    await waitFor(() => started.pi.sent.length === 1);
    // Stale agent_settled from the previous turn must not release the new admission.
    started.pi.emit("agent_settled", { type: "agent_settled" });
    await expect(submitPiInput(pid, REF, instanceId, "second", undefined, started.deps))
      .resolves.toMatchObject({ type: "rejected", message: expect.stringMatching(/not been confirmed/) });
    expect(started.pi.sent).toHaveLength(1);
    started.pi.emit("agent_start", { type: "agent_start" });
    started.pi.emit("message_start", { message: { role: "user", content: [{ type: "text", text: "queued after prior settle" }] } });
    await expect(first).resolves.toEqual({ type: "accepted" });
  });

  it("answers configure as uncertain after configureMs while keeping submits refused until setModel settles", async () => {
    const started = await startPi({ configureMs: 80 });
    const { instanceId } = await started.connect();
    let resolveModel!: (ok: boolean) => void;
    started.pi.setModelImpl = () => new Promise<boolean>((resolve) => { resolveModel = resolve; });
    const change = configurePi(pid, REF, instanceId, { model: "openai/gpt-x" }, undefined, started.deps);
    await expect(change).resolves.toMatchObject({ type: "uncertain", message: expect.stringMatching(/did not finish switching/) });
    // Still fail-closed while setModel is pending.
    await expect(submitPiInput(pid, REF, instanceId, "too early", undefined, started.deps))
      .resolves.toMatchObject({ type: "rejected", message: expect.stringMatching(/applying a model change/) });
    resolveModel(true);
    await waitFor(async () => (await submitPiInput(pid, REF, instanceId, "after settle", undefined, started.deps)).type === "accepted");
  });

  it("lets a newer instance in the same process take over the endpoint", async () => {
    const first = await startPi();
    const old = (await first.connect()).instanceId;
    const second = await startPi({ socketBases: [first.base] });
    const next = (await second.connect()).instanceId;
    expect(next).not.toBe(old);
    // The older instance's late shutdown must not remove its replacement's socket.
    first.pi.emit("session_shutdown", { reason: "reload" });
    expect(await piInputReachable(pid, second.deps)).toBe(true);
  });

  it("steers mid-turn via sendUserMessage({ deliverAs: 'steer' }) while streaming and refuses idle/dialog/draft", async () => {
    const started = await startPi();
    const { instanceId } = await started.connect();

    // Idle session rejects steer (must use normal submit).
    await expect(steerPiInput(pid, REF, instanceId, "steer idle", undefined, started.deps)).resolves.toMatchObject({
      type: "rejected",
      message: expect.stringMatching(/idle/),
    });

    // Working session with open dialog rejects steer.
    started.pi.idle = false;
    started.pi.emit("ui_prompt_start");
    await expect(steerPiInput(pid, REF, instanceId, "steer dialog", undefined, started.deps)).resolves.toMatchObject({
      type: "rejected",
      message: expect.stringMatching(/dialog/),
    });
    started.pi.emit("ui_prompt_end");

    // Working session with terminal draft rejects steer.
    started.pi.draft = "unsent draft";
    await expect(steerPiInput(pid, REF, instanceId, "steer draft", undefined, started.deps)).resolves.toMatchObject({
      type: "rejected",
      message: expect.stringMatching(/terminal draft/),
    });
    started.pi.draft = "";

    // Working session with clean editor accepts steer immediately via deliverAs: "steer".
    await expect(steerPiInput(pid, REF, instanceId, "focus on tests", undefined, started.deps)).resolves.toEqual({
      type: "accepted",
    });
    expect(started.pi.sent).toEqual([
      { text: "focus on tests", options: { expandPromptTemplates: false, deliverAs: "steer" } },
    ]);
  });
});
