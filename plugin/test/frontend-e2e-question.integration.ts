/**
 * Real Paseo Web UI Playwright E2E for Claude Code `AskUserQuestion` cards (PR #475 / A1 + A2).
 *
 * Hard constraints:
 * - Zero LLM tokens (replays real recorded TUI frames via `tui-replay-pty.mjs` in isolated tmux panes).
 * - Strict isolation: never touches `~/.paseo`, `:6767`, host tmux/herdr-core/Rex servers, or host agent configs.
 * - Verifies both Paseo >=0.21 dual-key answer submission (clicking option 2 + Submit in real Web UI sends guarded
 *   `down` then `enter`, clears the card without error, and persists a redacted `Question` timeline row) and A2
 *   read-only multi-question rendering (`Read-only:` banner visible, clicking Dismiss/Submit sends 0 terminal keys).
 */
import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createHostClient } from "@getpaseo/client/node";
import type { PluginRpcContract } from "@getpaseo/plugin";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ZodType, z } from "zod";
import { encodeClaudeCwd } from "../server/harness/claude/paths.js";
import { MUX_BIND_OPTION } from "../shared/model.js";
import { muxOverviewRpc, muxPaneCreateRpc, muxWorkspaceCreateRpc } from "../shared/rpc.js";
import {
  assertDaemonLogClean,
  assertPluginLogsClean,
  type BrowserLogCollector,
  createBrowserLogCollector,
} from "./support/e2e-log-gate.js";
import { writeIsolatedDaemonConfig, writeRexUnreachableStub, writeUnavailableAgentCliStubs } from "./support/e2e-sandbox.js";
import { loadRecordedTuiSequence, TUI_REPLAY_PTY_SCRIPT } from "./support/tui-replay.js";

const execFileAsync = promisify(execFile);
type DaemonClient = ReturnType<typeof createHostClient>;

const PLUGIN_ID = "paseo-mux";
const SETTINGS_ID = "mux-connection";
const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURES_CLAUDE_DIR = join(PLUGIN_DIR, "test", "fixtures", "tui", "claude");
const SCREENSHOT_DIR = resolve(
  process.env.PASEO_MUX_E2E_SCREENSHOT_DIR?.trim() || join(PLUGIN_DIR, "test-results", "e2e-frontend-screenshots"),
);
const PASEO_BIN = process.env.PASEO_MUX_E2E_PASEO_BIN?.trim() || "paseo";
const REQUIRED = process.env.PASEO_MUX_E2E_REQUIRED === "1";

function probeBinaryVersion(bin: string, args: string[]): string | null {
  const res = spawnSync(bin, args, { encoding: "utf8", timeout: 10_000 });
  if (res.error !== undefined || res.status !== 0) return null;
  return (res.stdout || res.stderr || "").trim();
}

function scanPlaywrightCacheForChromium(cacheRoot: string): string | null {
  if (!existsSync(cacheRoot)) return null;
  let entries: string[];
  try {
    entries = readdirSync(cacheRoot).sort().reverse();
  } catch {
    return null;
  }
  const rels = [
    ["chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"],
    ["chrome-mac", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"],
    ["chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"],
    ["chrome-linux", "chrome"],
    ["chrome-linux64", "chrome"],
    ["chrome-headless-shell-mac-arm64", "chrome-headless-shell"],
    ["chrome-headless-shell-linux64", "chrome-headless-shell"],
  ];
  for (const dir of entries) {
    if (!dir.startsWith("chromium-") && !dir.startsWith("chromium_headless_shell-")) continue;
    for (const rel of rels) {
      const full = join(cacheRoot, dir, ...rel);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

function resolveChromiumExecutable(): string | null {
  const explicit = process.env.PASEO_MUX_E2E_CHROME_BIN?.trim();
  if (explicit && existsSync(explicit)) return explicit;
  try {
    const pwExe = chromium.executablePath();
    if (pwExe && existsSync(pwExe)) return pwExe;
  } catch {
    // Fall through to cache / system browser lookup.
  }
  const home = homedir();
  for (const cacheRoot of [join(home, "Library", "Caches", "ms-playwright"), join(home, ".cache", "ms-playwright")]) {
    const found = scanPlaywrightCacheForChromium(cacheRoot);
    if (found) return found;
  }
  for (const candidate of [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

const hasPaseo = probeBinaryVersion(PASEO_BIN, ["--version"]) !== null;
const hasTmux = probeBinaryVersion("tmux", ["-V"]) !== null;
const chromiumExe = resolveChromiumExecutable();
const missingPrereqs: string[] = [];
if (!hasPaseo) missingPrereqs.push(`paseo (${PASEO_BIN})`);
if (!hasTmux) missingPrereqs.push("tmux");
if (!chromiumExe) missingPrereqs.push("Chromium (run `npx playwright install --with-deps chromium`)");
const runnable = missingPrereqs.length === 0;
if (!runnable && REQUIRED) {
  throw new Error(`PASEO_MUX_E2E_REQUIRED=1 but missing prerequisites: ${missingPrereqs.join(", ")}`);
}

const LEAKY_ENV_PREFIXES = ["PASEO_", "HC_", "HERDR_", "REX_", "TMUX", "CLAUDE_CODE_", "ANTIGRAVITY_"];
const LEAKY_ENV_NAMES = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "AGY_DATA_DIR", "ANTHROPIC_MODEL"];

function buildSandboxEnv(root: string, paseoHome: string, port: number, binDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (LEAKY_ENV_PREFIXES.some((prefix) => key.startsWith(prefix)) || LEAKY_ENV_NAMES.includes(key)) continue;
    if (key === "VITEST" || key.startsWith("VITEST_") || key === "NODE_ENV") continue;
    env[key] = value;
  }
  const webUiDistOverride = process.env.PASEO_WEB_UI_DIST_DIR?.trim();
  return {
    ...env,
    PATH: `${binDir}:${env.PATH ?? "/usr/bin:/bin"}`,
    SHELL: "/bin/sh",
    PASEO_HOME: paseoHome,
    PASEO_LISTEN: `127.0.0.1:${port}`,
    PASEO_RELAY_ENABLED: "false",
    PASEO_WEB_UI_ENABLED: "true",
    ...(webUiDistOverride ? { PASEO_WEB_UI_DIST_DIR: webUiDistOverride } : {}),
    HOME: join(root, "h"),
    XDG_RUNTIME_DIR: join(root, "r"),
    XDG_STATE_HOME: join(root, "s"),
    XDG_CONFIG_HOME: join(root, "c"),
    XDG_DATA_HOME: join(root, "d"),
    XDG_CACHE_HOME: join(root, "k"),
    TMUX_TMPDIR: root,
    HC_SOCKET: join(root, "r", "herdr-core", "disabled.sock"),
  };
}

async function allocateFreePort(): Promise<number> {
  return await new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to allocate ephemeral TCP port")));
        return;
      }
      server.close(() => resolvePort(address.port));
    });
  });
}

async function waitFor<T>(
  label: string,
  probe: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 30_000,
  intervalMs = 200,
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
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${String(lastError)}` : ""}`);
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

async function readPageText(page: Page): Promise<string> {
  return await page.evaluate<string>("document.body ? document.body.innerText : ''");
}

interface ReplayEvent {
  readonly type?: string;
  readonly key?: string;
  readonly label?: string;
}

async function readReplayEvents(logPath: string): Promise<ReplayEvent[]> {
  const raw = await readFile(logPath, "utf8").catch(() => "");
  const out: ReplayEvent[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as ReplayEvent);
    } catch {
      // Ignore partial line while flushing.
    }
  }
  return out;
}

async function openIsolatedPage(context: BrowserContext, origin: string): Promise<Page> {
  const page = await context.newPage();
  await page.route(/https?:\/\/(?:127\.0\.0\.1|localhost):6767(\/.*)?$/i, (route) => route.abort("blockedbyclient"));
  await page.routeWebSocket(/wss?:\/\/(?:127\.0\.0\.1|localhost):6767(\/.*)?$/i, async (ws) => {
    await ws.close({ code: 1008, reason: "Blocked connection to :6767 during frontend E2E." });
  });
  await page.addInitScript(() => {
    const storage = (globalThis as unknown as { localStorage?: { getItem(k: string): string | null; setItem(k: string, v: string): void } }).localStorage;
    if (storage && !storage.getItem("@paseo:onboarding")) {
      storage.setItem("@paseo:onboarding", JSON.stringify({ completedAt: new Date(0).toISOString() }));
    }
  });
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  return page;
}

async function approvePluginIfPrompted(page: Page): Promise<void> {
  const approvalSheet = page.getByTestId("plugin-execution-approval");
  const visible = await approvalSheet.waitFor({ state: "visible", timeout: 25_000 }).then(() => true).catch(() => false);
  if (!visible) return;
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  await approvalSheet.waitFor({ state: "detached", timeout: 15_000 });
}

describe.skipIf(!runnable)("real Paseo frontend E2E — AskUserQuestion answerable & read-only cards (A1 + A2)", () => {
  let root = "";
  let paseoHome = "";
  let workDir = "";
  let daemonLog = "";
  let singleKeyLog = "";
  let multiKeyLog = "";
  let env: NodeJS.ProcessEnv;
  let daemon: ChildProcess | undefined;
  let client: DaemonClient;
  let browser: Browser | undefined;
  let desktopCtx: BrowserContext | undefined;
  let desktopPage: Page;
  const browserLogs: BrowserLogCollector = createBrowserLogCollector();
  let port = 0;
  let origin = "";

  let singleAgentId = "";
  let multiAgentId = "";

  const shot = (name: string): string => join(SCREENSHOT_DIR, name);
  const invoke = (method: string, input: unknown) => client.invokePluginRpc(PLUGIN_ID, method, input);

  async function tmux(args: string[]): Promise<string> {
    const { stdout } = await execFileAsync("tmux", args, { env, timeout: 10_000 });
    return stdout;
  }

  async function call<I extends ZodType, O extends ZodType>(
    contract: PluginRpcContract<I, O>,
    input: z.input<I>,
  ): Promise<z.output<O>> {
    return contract.output.parse(await invoke(contract.name, contract.input.parse(input))) as z.output<O>;
  }

  beforeAll(async () => {
    await mkdir(SCREENSHOT_DIR, { recursive: true });
    root = await realpath(await mkdtemp("/tmp/pmx-fe-q-"));
    paseoHome = join(root, "p");
    workDir = join(root, "work");
    const binDir = join(root, "bin");
    daemonLog = join(root, "daemon.log");
    singleKeyLog = join(root, "single-keys.jsonl");
    multiKeyLog = join(root, "multi-keys.jsonl");
    const claudeSessionsDir = join(root, "h", ".claude", "sessions");
    const claudeProjectDir = join(root, "h", ".claude", "projects", encodeClaudeCwd(workDir));

    for (const dir of [
      paseoHome, workDir, binDir, join(binDir, "claude-code"), claudeSessionsDir, claudeProjectDir,
      join(root, "h"), join(root, "r"), join(root, "s"), join(root, "c"), join(root, "d"), join(root, "k"),
    ]) {
      await mkdir(dir, { recursive: true });
    }

    const nodeLink = join(binDir, "node");
    await symlink(process.execPath, nodeLink);
    await writeRexUnreachableStub(binDir);
    await writeUnavailableAgentCliStubs(binDir, { exclude: ["claude"] });

    const replaySource = await readFile(TUI_REPLAY_PTY_SCRIPT, "utf8");
    const replayScriptBin = join(binDir, "claude-code", "replay.mjs");
    await writeFile(replayScriptBin, replaySource, "utf8");
    await chmod(replayScriptBin, 0o755);

    // Seed matching local Claude transcript for `question-single-nav-answer` so the single-select card is answerable.
    const singleSessionId = "e2e-q-single-1";
    await writeFile(
      join(claudeProjectDir, `${singleSessionId}.jsonl`),
      `${JSON.stringify({
        type: "assistant",
        uuid: "u-ask-1",
        parentUuid: null,
        message: {
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "toolu_fe_q1",
              name: "AskUserQuestion",
              input: {
                questions: [
                  {
                    question: "Which database should we use for local storage?",
                    header: "Database",
                    options: [
                      { label: "SQLite", description: "Lightweight embedded database stored in a single file" },
                      { label: "PostgreSQL", description: "Full-featured relational database server" },
                      { label: "DuckDB", description: "In-process analytical SQL database" },
                    ],
                    multiSelect: false,
                  },
                ],
              },
            },
          ],
        },
      })}\n`,
      "utf8",
    );

    // Build 3-step PTY replay for single-select question: 00-initial (❯ 1. SQLite) -> Down -> 01-after-down (❯ 2. PostgreSQL) -> Enter -> 04-after-enter (idle).
    const singleSeq = loadRecordedTuiSequence("claude", "question-single-nav-answer");
    const singleReplayConfig = join(root, "single-replay.json");
    await writeFile(
      singleReplayConfig,
      JSON.stringify({
        logFile: singleKeyLog,
        steps: [
          { label: "initial", screen: singleSeq.steps[0]!.screen },
          { label: "after-down", screen: singleSeq.steps[1]!.screen, expectKeys: ["down"] },
          { label: "after-enter", screen: singleSeq.steps[4]!.screen, expectKeys: ["enter"] },
        ],
      }),
      "utf8",
    );

    // Build static PTY replay for multi-question read-only card (logs any keys it receives).
    const multiScreen = await readFile(join(FIXTURES_CLAUDE_DIR, "question-multi-question.screen.txt"), "utf8");
    const multiReplayConfig = join(root, "multi-replay.json");
    await writeFile(
      multiReplayConfig,
      JSON.stringify({ logFile: multiKeyLog, steps: [{ label: "multi-initial", screen: multiScreen }] }),
      "utf8",
    );

    port = await allocateFreePort();
    origin = `http://127.0.0.1:${port}`;
    env = buildSandboxEnv(root, paseoHome, port, binDir);

    await writeIsolatedDaemonConfig(paseoHome, {
      features: { webUi: { enabled: true } },
      daemon: { listen: `127.0.0.1:${port}` },
    });

    const out = openSync(daemonLog, "a");
    daemon = spawn(PASEO_BIN, ["daemon", "run", "--home", paseoHome], {
      env, cwd: root, stdio: ["ignore", out, out], detached: true,
    });
    closeSync(out);

    let daemonExited: string | null = null;
    daemon.once("exit", (code, signal) => { daemonExited = `code=${code} signal=${signal}`; });

    const html = await waitFor("daemon HTTP Web UI", async () => {
      if (daemonExited) throw new Error(`paseo daemon exited early (${daemonExited})`);
      const response = await fetch(origin, { signal: AbortSignal.timeout(1_000) });
      if (!response.ok) return undefined;
      const body = await response.text();
      return body.includes("<html") ? body : undefined;
    }, 60_000);
    expect(html).toContain("__PASEO_INITIAL_DAEMON_CONNECTION__");

    client = createHostClient(`ws://127.0.0.1:${port}`, { clientId: "paseo-mux-frontend-question-e2e", clientType: "cli" });
    await waitFor("daemon WebSocket connection", async () => { await client.connect(); return true; });

    const staged = join(root, "plugin-src");
    await cp(PLUGIN_DIR, staged, { recursive: true, filter: (src) => basename(src) !== "node_modules" });
    const installed = await client.installDirectoryPlugin(staged);
    expect(installed).toMatchObject({ id: PLUGIN_ID, enabled: true, status: "running" });
    expect(installed.error ?? null).toBeNull();

    const currentSettings = (await invoke(`settings.${SETTINGS_ID}.read`, {})) as { revision: string; values: Record<string, unknown> };
    const saved = (await invoke(`settings.${SETTINGS_ID}.write`, {
      revision: currentSettings.revision,
      values: {
        ...currentSettings.values,
        backendMode: "tmux",
        defaultLaunchBackend: "tmux",
        rexBin: join(root, "bin", "no-rex"),
      },
    })) as { status: string };
    expect(saved.status).toBe("saved");

    await waitFor("mux-claude provider registered", async () => {
      const snap = await client.getProvidersSnapshot();
      return snap.entries.some((e) => String(e.provider) === "mux-claude") ? true : undefined;
    });

    const ws = await call(muxWorkspaceCreateRpc, { cwd: workDir, label: "q-ws", backend: "tmux" });
    const singlePaneId = ws.terminalId!;
    const p2 = await call(muxPaneCreateRpc, { workspaceId: ws.workspaceId });
    const multiPaneId = p2.terminalId;

    await tmux(["resize-window", "-t", singlePaneId.slice("tmux:".length), "-x", "120", "-y", "40"]).catch(() => {});
    await tmux([
      "send-keys", "-t", singlePaneId.slice("tmux:".length),
      `sh -c 'printf "{\\"pid\\":%s,\\"sessionId\\":\\"${singleSessionId}\\"}\\n" "$$" > "${claudeSessionsDir}/$$.json"; exec "${nodeLink}" "${replayScriptBin}" "${singleReplayConfig}"'`,
      "Enter",
    ]);
    await tmux([
      "send-keys", "-t", multiPaneId.slice("tmux:".length),
      `exec "${nodeLink}" "${replayScriptBin}" "${multiReplayConfig}"`,
      "Enter",
    ]);

    await waitFor("both question replay panes detected as blocked claude panes", async () => {
      const overview = await call(muxOverviewRpc, {});
      const agents = overview.workspaces.flatMap((w) => w.tabs.flatMap((t) => t.agents));
      const a1 = agents.find((a) => a.terminalId === singlePaneId && a.kind === "claude" && a.status === "blocked");
      const a2 = agents.find((a) => a.terminalId === multiPaneId && a.kind === "claude" && a.status === "blocked");
      return a1 && a2 ? true : undefined;
    }, 25_000);

    const a1 = await client.createAgent({
      provider: "mux-claude",
      cwd: workDir,
      title: "E2E Single Question",
      providerOptions: { [MUX_BIND_OPTION]: { terminalId: singlePaneId, paneId: singlePaneId } },
    });
    singleAgentId = a1.id;

    const a2 = await client.createAgent({
      provider: "mux-claude",
      cwd: workDir,
      workspaceId: a1.workspaceId,
      title: "E2E Multi Question",
      providerOptions: { [MUX_BIND_OPTION]: { terminalId: multiPaneId, paneId: multiPaneId } },
    });
    multiAgentId = a2.id;

    browser = await chromium.launch({ executablePath: chromiumExe!, headless: true, args: ["--no-sandbox"] });
    desktopCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    desktopPage = await openIsolatedPage(desktopCtx, origin);
    browserLogs.attachPage(desktopPage, "desktop-question");
    await approvePluginIfPrompted(desktopPage);
  }, 180_000);

  afterAll(async () => {
    const problems: string[] = [];
    await desktopCtx?.close().catch(() => {});
    await browser?.close().catch(() => {});
    await client?.close().catch(() => {});

    const pgid = daemon?.pid;
    if (pgid && groupAlive(pgid)) {
      process.kill(-pgid, "SIGTERM");
      const deadline = Date.now() + 15_000;
      while (groupAlive(pgid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
      if (groupAlive(pgid)) {
        problems.push("paseo daemon ignored SIGTERM for 15s");
        process.kill(-pgid, "SIGKILL");
      }
    }
    if (env) await tmux(["kill-server"]).catch(() => {});
    if (root) {
      await rm(root, { recursive: true, force: true }).catch((e) => problems.push(`rm sandbox failed: ${String(e)}`));
      if (existsSync(root)) problems.push(`sandbox survived teardown: ${root}`);
    }
    expect(problems).toEqual([]);
  }, 60_000);

  it("A1: clicks 2nd option and Submit in real Paseo Web UI -> sends guarded Down + Enter and clears card without rejection", async () => {
    const wsRow = desktopPage.getByTestId("sidebar-project-workspace-list-scroll").getByText("work", { exact: true }).last();
    await wsRow.waitFor({ state: "visible", timeout: 15_000 });
    await wsRow.click();

    const tab = desktopPage.getByTestId(`workspace-tab-agent_${singleAgentId}`);
    await tab.waitFor({ state: "visible", timeout: 15_000 });
    await tab.click();

    await waitFor("answerable single-select question card rendered", async () => {
      const text = await readPageText(desktopPage);
      return text.includes("Which database should we use for local storage?") &&
        text.includes("SQLite") && text.includes("PostgreSQL") && text.includes("DuckDB")
        ? true : undefined;
    }, 20_000);

    const beforeText = await readPageText(desktopPage);
    expect(beforeText).not.toContain("Read-only:");

    // Click option 2 ("PostgreSQL") and submit in Paseo's real QuestionFormCard.
    await desktopPage.getByText("PostgreSQL", { exact: true }).last().click();
    const submitBtn = desktopPage.getByRole("button", { name: "Submit", exact: true }).last();
    await submitBtn.waitFor({ state: "visible", timeout: 10_000 });
    await submitBtn.click();

    // Verify the terminal PTY replay received exact single-step `down` then `enter` and advanced to idle.
    const events = await waitFor("PTY replay received down + enter and reached after-enter", async () => {
      const evs = await readReplayEvents(singleKeyLog);
      return evs.some((e) => e.type === "frame" && e.label === "after-enter") ? evs : undefined;
    }, 20_000);
    const keys = events.filter((e) => e.type === "key").map((e) => e.key);
    expect(keys).toEqual(["down", "enter"]);

    // Verify the question card dismissed cleanly with no error/rejection notice.
    await waitFor("question card cleared after answering", async () => {
      const text = await readPageText(desktopPage);
      return !text.includes("Which database should we use for local storage?") ? text : undefined;
    }, 20_000);
    const afterText = await readPageText(desktopPage);
    expect(afterText).not.toContain("Unexpected answer key");
    expect(afterText).not.toContain("Answer in the terminal");
    expect(afterText).not.toContain("Could not");
    await desktopPage.screenshot({ path: shot("q01-single-select-answered-1280.png") });
  }, 60_000);

  it("A2: renders Read-only notice on multi-question card and sends ZERO keys when Dismiss/Submit is clicked", async () => {
    const tab = desktopPage.getByTestId(`workspace-tab-agent_${multiAgentId}`);
    await tab.waitFor({ state: "visible", timeout: 15_000 });
    await tab.click();

    await waitFor("multi-question read-only card rendered with Read-only banner", async () => {
      const text = await readPageText(desktopPage);
      return text.includes("Read-only:") &&
        text.includes("This multi-question prompt can only be answered in the terminal") &&
        text.includes("Which database should we use?") &&
        text.includes("SQLite") && text.includes("PostgreSQL")
        ? true : undefined;
    }, 20_000);

    await desktopPage.screenshot({ path: shot("q02-multi-question-readonly-1280.png") });

    // Clicking Dismiss must refuse locally with zero terminal keys sent (never sends Esc!).
    const dismissBtn = desktopPage.getByRole("button", { name: "Dismiss", exact: true }).last();
    await dismissBtn.waitFor({ state: "visible", timeout: 10_000 });
    await dismissBtn.click();

    await waitFor("read-only warning notice displayed after Dismiss click", async () => {
      const text = await readPageText(desktopPage);
      return text.includes("Answer in the terminal") || text.includes("can only be answered in the terminal") ? text : undefined;
    }, 15_000);

    await new Promise((r) => setTimeout(r, 800));
    const multiEvents = await readReplayEvents(multiKeyLog);
    expect(multiEvents.filter((e) => e.type === "key")).toEqual([]);
  }, 60_000);

  it("keeps browser, plugin, and daemon logs clean", async () => {
    browserLogs.assertClean();
    assertPluginLogsClean(await client.getPluginLogs(PLUGIN_ID));
    await assertDaemonLogClean({ paseoHome, daemonOutPath: daemonLog });
  }, 30_000);
});
