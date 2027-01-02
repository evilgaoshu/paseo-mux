// Isolated `paseo daemon` + one real terminal backend (tmux, herdr-core or Rex) for tests that run a real agent CLI
// against a local fake model API. Chats are opened the way `+ New` does it, so tests never type into a pane themselves.
import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createHostClient } from "@getpaseo/client/node";
import { parseRexVersionJson } from "../../server/rex/parse.js";
import { auditDaemonLogFiles, formatLogViolations, type LogAllowlistEntry } from "./e2e-log-gate.js";
import {
  prepareIsolatedRexShellEnv,
  type SandboxAgentCliName,
  writeIsolatedDaemonConfig,
  writeIsolatedShellProfiles,
  writeRexUnreachableStub,
  writeUnavailableAgentCliStubs,
} from "./e2e-sandbox.js";

const execFileAsync = promisify(execFile);
const PLUGIN_ID = "paseo-mux";
const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export type RealBackend = "tmux" | "herdr-core" | "rex";
export type DaemonClient = ReturnType<typeof createHostClient>;

/** Everything that could point the daemon, a backend or an agent CLI at the user's own state, login or API endpoint. */
const LEAKY_ENV =
  /^(PASEO_|HC_|HERDR_|REX_|TMUX|CLAUDE|CODEX_|PI_|ANTIGRAVITY_|AGY_|ANTHROPIC_|OPENAI_|GEMINI_|VITEST|NODE_ENV$|AWS_|GOOGLE_|.*_PROXY$|.*_proxy$)/;

export function hasBinary(bin: string, args: string[] = ["--version"]): boolean {
  const res = spawnSync(bin, args, { stdio: "ignore", timeout: 20_000 });
  return res.error === undefined && res.status === 0;
}

export function hasBackend(backend: RealBackend): boolean {
  if (backend === "tmux") return hasBinary("tmux", ["-V"]);
  if (backend === "herdr-core") return hasBinary("herdr-core");
  // Debian ships an unrelated Perl `rex`.
  const res = spawnSync("rex", ["--autostart=false", "version", "--json"], { encoding: "utf8", timeout: 10_000 });
  return res.status === 0 && parseRexVersionJson(res.stdout ?? "") !== null;
}

export async function waitFor<T>(
  label: string,
  probe: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${String(lastError)}` : ""}`);
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export interface RealCliSandbox {
  readonly root: string;
  readonly home: string;
  readonly client: DaemonClient;
  /** What the pane shows right now, read from the backend itself; for failure output only. */
  readScreen(terminalId: string): Promise<string>;
  /** Press Enter as a person at the terminal would, past Mux. */
  pressEnter(terminalId: string): Promise<void>;
  /** Type one line into the pane and press Enter, as a person at the terminal would. */
  typeLine(terminalId: string, text: string): Promise<void>;
  /** Give a tmux pane, alone in its window, another size, as attaching from a phone does. */
  resizeTmuxPane(terminalId: string, cols: number, rows: number): Promise<void>;
  stop(): Promise<void>;
}

export async function startRealCliSandbox(options: {
  backend: RealBackend;
  agent: SandboxAgentCliName;
  /** Environment for the agent CLI, given the sandbox home directory. */
  env: (home: string) => NodeJS.ProcessEnv;
  /** Writes the agent CLI's config into the sandbox home directory. */
  seed: (home: string) => Promise<void>;
  /** Daemon log errors that a test causes on purpose. */
  logAllowlist?: readonly LogAllowlistEntry[];
}): Promise<RealCliSandbox> {
  const { backend } = options;
  // A short path keeps Unix socket paths under the limit.
  const root = await realpath(await mkdtemp(`/tmp/pmx-rc-${backend[0]}-`));
  const dir = (name: string) => join(root, name);
  const home = dir("h");
  const daemonOutPath = dir("daemon.out");
  const cleanups: Array<() => Promise<void>> = [];
  const problems: string[] = [];

  const stop = async () => {
    for (const cleanup of cleanups.reverse()) await cleanup().catch((error) => problems.push(String(error)));
    const violations = await auditDaemonLogFiles({ paseoHome: dir("paseo"), daemonOutPath }, { allowlist: options.logAllowlist });
    if (violations.length > 0) problems.push(formatLogViolations(violations));
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    if (problems.length > 0) throw new Error(problems.join("; "));
  };

  /** SIGTERM, then SIGKILL, and report a process that needed it. A negative pid is a process group. */
  const terminate = async (label: string, pid: number) => {
    if (!alive(pid)) return;
    process.kill(pid, "SIGTERM");
    const deadline = Date.now() + 15_000;
    while (alive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    if (!alive(pid)) return;
    process.kill(pid, "SIGKILL");
    throw new Error(`${label} ignored SIGTERM`);
  };

  try {
    for (const name of ["paseo", "bin", "h", "r", "s", "c/herdr-core", "d", "k"]) await mkdir(dir(name), { recursive: true });
    if (backend !== "rex") await writeRexUnreachableStub(dir("bin"));
    await writeUnavailableAgentCliStubs(dir("bin"), { exclude: [options.agent] });
    await writeFile(dir("c/herdr-core/config.toml"), 'notes = false\nshell = ["/bin/sh"]\n');
    await writeIsolatedDaemonConfig(dir("paseo"));
    await options.seed(home);

    const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !LEAKY_ENV.test(key)));
    const env: NodeJS.ProcessEnv = {
      ...inherited,
      PATH: `${dir("bin")}${delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`,
      SHELL: "/bin/sh",
      TERM: "xterm-256color",
      HOME: home,
      PASEO_HOME: dir("paseo"),
      PASEO_LISTEN: dir("d.sock"),
      PASEO_RELAY_ENABLED: "false",
      XDG_RUNTIME_DIR: dir("r"),
      XDG_STATE_HOME: dir("s"),
      XDG_CONFIG_HOME: dir("c"),
      XDG_DATA_HOME: dir("d"),
      XDG_CACHE_HOME: dir("k"),
      TMUX_TMPDIR: root,
      HC_SESSION: "s",
      HC_SOCKET: dir("r/herdr-core/s.sock"),
      REX_RUNTIME_DIR: dir("r"),
      REX_AUTOSTART: "0",
      // Nothing here may reach the network: only loopback bypasses this dead proxy.
      HTTP_PROXY: "http://127.0.0.1:9",
      HTTPS_PROXY: "http://127.0.0.1:9",
      NO_PROXY: "127.0.0.1,localhost",
      ...options.env(home),
    };
    const run = (bin: string, args: string[]) => execFileAsync(bin, args, { env, cwd: root, timeout: 10_000 });
    const start = (bin: string, args: string[], outPath: string, detached = false): ChildProcess => {
      const out = openSync(outPath, "a");
      const child = spawn(bin, args, { env, cwd: root, stdio: ["ignore", out, out], detached });
      closeSync(out);
      return child;
    };

    if (backend === "tmux") {
      // Login shells spawned by tmux (e.g. Debian `-bash` running `/etc/profile`) reset PATH to system defaults,
      // wiping both `dir("bin")` stubs and host user dirs like `~/.local/bin` where `claude` is installed.
      await writeIsolatedShellProfiles({
        homeDir: home,
        baseEnv: env,
        pathPrefixDirs: [dir("bin")],
      });
      cleanups.push(async () => {
        await run("tmux", ["kill-server"]).catch(() => {});
      });
    } else if (backend === "herdr-core") {
      await run("herdr-core", ["server", "start", "--json"]);
      cleanups.push(async () => {
        const { stdout: status } = await run("herdr-core", ["server", "status", "--json"]);
        const { pid, holders = [] } = JSON.parse(status) as { pid?: number; holders?: Array<{ pid?: number }> };
        const { stdout: list } = await run("herdr-core", ["ls", "--json"]);
        const parsed = JSON.parse(list) as Array<{ address: string }> | { terminals?: Array<{ address: string }> };
        for (const t of Array.isArray(parsed) ? parsed : (parsed.terminals ?? [])) {
          await run("herdr-core", ["kill", t.address, "--json"]).catch(() => {});
        }
        await run("herdr-core", ["server", "stop", "--json"]).catch(() => {});
        for (const p of [pid, ...holders.map((h) => h.pid)]) if (p) await terminate("herdr-core", p);
      });
    } else {
      const rexServerEnv = await prepareIsolatedRexShellEnv({
        baseEnv: env,
        homeDir: home,
        zdotDir: dir("zdot"),
        pathPrefixDirs: [dir("bin")],
      });
      const rexOut = openSync(dir("rex.out"), "a");
      const server = spawn("rex", ["server", "run", "--restore=false", "--no-fs", "--state-dir", dir("s/rex-server")], {
        env: rexServerEnv,
        cwd: root,
        stdio: ["ignore", rexOut, rexOut],
      });
      closeSync(rexOut);
      cleanups.push(async () => {
        await run("rex", ["--autostart=false", "server", "stop"]).catch(() => {});
        if (server.pid) await terminate("rex server", server.pid);
      });
      await waitFor("sandbox Rex server", async () => {
        const { stdout } = await run("rex", ["--autostart=false", "server", "status", "--json"]);
        return (JSON.parse(stdout) as { endpoint?: string }).endpoint === `unix://${dir("r/server.sock")}` ? true : undefined;
      });
    }

    const daemon = start("paseo", ["daemon", "run", "--home", dir("paseo")], daemonOutPath, true);
    cleanups.push(async () => {
      if (daemon.pid) await terminate("paseo daemon", -daemon.pid);
    });
    await waitFor("daemon socket", () => (existsSync(dir("d.sock")) ? true : undefined), 60_000).catch(async (error) => {
      throw new Error(`${String(error)}\n${await readFile(daemonOutPath, "utf8")}`);
    });
    const client = createHostClient(`unix://${dir("d.sock")}`, { clientId: "paseo-mux-real-cli", clientType: "cli" });
    cleanups.push(() => client.close());
    await waitFor("daemon connection", async () => {
      await client.connect();
      return true;
    });

    // Without node_modules, as in an install from git.
    await cp(PLUGIN_DIR, dir("plugin-src"), { recursive: true, filter: (src) => basename(src) !== "node_modules" });
    const installed = await client.installDirectoryPlugin(dir("plugin-src"));
    if (installed.status !== "running") throw new Error(`plugin is ${installed.status}: ${installed.error}`);

    const settings = (await client.invokePluginRpc(PLUGIN_ID, "settings.mux-connection.read", {})) as {
      revision: string;
      values: Record<string, unknown>;
    };
    const saved = (await client.invokePluginRpc(PLUGIN_ID, "settings.mux-connection.write", {
      revision: settings.revision,
      values: {
        ...settings.values,
        backendMode: backend,
        rexBin: backend === "rex" ? "" : dir("no-rex"),
        ...(backend === "herdr-core" ? { herdrCoreSocketPath: dir("r/herdr-core/s.sock") } : {}),
      },
    })) as { status: string };
    if (saved.status !== "saved") throw new Error(`plugin settings were not saved: ${saved.status}`);
    await waitFor("provider", async () =>
      (await client.getProvidersSnapshot()).entries.some((e) => String(e.provider) === `mux-${options.agent}`) ? true : undefined,
    );

    const rexSessions = async (): Promise<Array<{ session_id: string }>> => {
      const { stdout } = await run("rex", ["--autostart=false", "ls", "--json"]);
      return (JSON.parse(stdout) as { sessions?: Array<{ session_id: string }> }).sessions ?? [];
    };
    const readScreen = async (terminalId: string): Promise<string> => {
      const id = terminalId.slice(terminalId.indexOf(":") + 1);
      if (backend === "tmux") return (await run("tmux", ["capture-pane", "-p", "-t", id])).stdout;
      if (backend === "herdr-core") return (await run("herdr-core", ["read", id, "--lines", "0"])).stdout;
      for (const { session_id } of await rexSessions()) {
        const args = ["--autostart=false", "capture", "-s", session_id, "-b", id, "--format=text", "--trim"];
        const screen = await run("rex", args).catch(() => null);
        if (screen) return screen.stdout;
      }
      return "(Rex block not found)";
    };
    const pressEnter = async (terminalId: string): Promise<void> => {
      const id = terminalId.slice(terminalId.indexOf(":") + 1);
      if (backend === "tmux") await run("tmux", ["send-keys", "-t", id, "Enter"]);
      else if (backend === "herdr-core") await run("herdr-core", ["keys", id, "enter", "--json"]);
      else {
        for (const { session_id } of await rexSessions()) {
          const args = ["--autostart=false", "send-key", "-s", session_id, "-b", id, "enter"];
          if (await run("rex", args).catch(() => null)) return;
        }
        throw new Error("Rex block not found");
      }
    };
    const typeLine = async (terminalId: string, text: string): Promise<void> => {
      const id = terminalId.slice(terminalId.indexOf(":") + 1);
      if (backend === "tmux") await run("tmux", ["send-keys", "-t", id, "-l", text]);
      // herdr-core's `send` presses Enter itself.
      else if (backend === "herdr-core") await run("herdr-core", ["send", id, text]);
      else {
        for (const { session_id } of await rexSessions()) {
          const args = ["--autostart=false", "send", "-s", session_id, "-b", id, text];
          if (await run("rex", args).catch(() => null)) break;
        }
      }
      if (backend === "herdr-core") return;
      await new Promise((r) => setTimeout(r, 500));
      await pressEnter(terminalId);
    };
    const resizeTmuxPane = async (terminalId: string, cols: number, rows: number): Promise<void> => {
      await run("tmux", ["resize-window", "-t", terminalId.slice(terminalId.indexOf(":") + 1), "-x", String(cols), "-y", String(rows)]);
    };
    return { root, home, client, readScreen, pressEnter, typeLine, resizeTmuxPane, stop };
  } catch (error) {
    await stop().catch(() => {});
    throw error;
  }
}
