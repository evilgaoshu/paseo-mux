/**
 * Real Paseo Web UI Playwright E2E for **Open current chat** in a read-only chat (#585).
 *
 * - Zero LLM tokens: the agent is `test/support/fake-claude.cjs`, typed at through an isolated tmux server.
 * - Strict isolation: never touches `~/.paseo`, `:6767`, host tmux/herdr-core/Rex servers, or host agent configs.
 * - Desktop (1280x800): `/new` in the terminal, then a double click. Phone (393x852, touch): the agent exits and starts
 *   again, then the pane closes. Every line and `Esc` the fake receives is logged, which proves the action writes nothing.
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
import { MUX_BIND_OPTION } from "../shared/model.js";
import { muxOverviewRpc, muxPaneCreateRpc, muxWorkspaceCreateRpc } from "../shared/rpc.js";
import {
  assertDaemonLogClean,
  assertPluginLogsClean,
  type BrowserLogCollector,
  createBrowserLogCollector,
} from "./support/e2e-log-gate.js";
import { writeIsolatedDaemonConfig, writeRexUnreachableStub, writeUnavailableAgentCliStubs } from "./support/e2e-sandbox.js";

const execFileAsync = promisify(execFile);
type DaemonClient = ReturnType<typeof createHostClient>;

const PLUGIN_ID = "paseo-mux";
const SETTINGS_ID = "mux-connection";
const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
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

const LEAKY_ENV_PREFIXES = ["PASEO_", "HC_", "HERDR_", "REX_", "TMUX", "CLAUDE_CODE_", "ANTIGRAVITY_", "FAKE_CLAUDE_"];
const LEAKY_ENV_NAMES = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "AGY_DATA_DIR", "ANTHROPIC_MODEL"];

function buildSandboxEnv(root: string, paseoHome: string, port: number, stubBinDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (LEAKY_ENV_PREFIXES.some((prefix) => key.startsWith(prefix)) || LEAKY_ENV_NAMES.includes(key)) continue;
    if (key === "VITEST" || key.startsWith("VITEST_") || key === "NODE_ENV") continue;
    env[key] = value;
  }
  const webUiDistOverride = process.env.PASEO_WEB_UI_DIST_DIR?.trim();
  return {
    ...env,
    PATH: `${stubBinDir}:${env.PATH ?? "/usr/bin:/bin"}`,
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
    CLAUDE_CONFIG_DIR: join(root, "h", ".claude"),
    FAKE_CLAUDE_EVENT_LOG: join(root, "events.jsonl"),
    FAKE_CLAUDE_GATE_DIR: join(root, "gates"),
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

const pillId = "plugin-composer-pill-paseo-mux-mux-current-chat";
const pillOf = (page: Page) => page.locator(`[data-testid='${pillId}']:visible`).first();

interface FakeEvent {
  readonly event: string;
  readonly pid: number;
  readonly text?: string;
}

describe.skipIf(!runnable)("real Paseo frontend E2E — Open current chat (#585)", () => {
  let root = "";
  let paseoHome = "";
  let workDir = "";
  let daemonLog = "";
  let claudeBin = "";
  let env: NodeJS.ProcessEnv;
  let daemon: ChildProcess | undefined;
  let client: DaemonClient;
  let browser: Browser | undefined;
  let desktop: Page | undefined;
  let phone: Page | undefined;
  let desktopPane = "";
  let phonePane = "";
  const browserLogs: BrowserLogCollector = createBrowserLogCollector();
  let origin = "";

  const invoke = (method: string, input: unknown) => client.invokePluginRpc(PLUGIN_ID, method, input);

  async function tmux(args: string[]): Promise<string> {
    const { stdout } = await execFileAsync("tmux", args, { env, timeout: 10_000 });
    return stdout;
  }

  async function call<I extends ZodType, O extends ZodType>(contract: PluginRpcContract<I, O>, input: z.input<I>): Promise<z.output<O>> {
    return contract.output.parse(await invoke(contract.name, contract.input.parse(input))) as z.output<O>;
  }

  /** The user at the keyboard of the real terminal. */
  async function typeInTerminal(terminalId: string, line: string): Promise<void> {
    const target = terminalId.slice("tmux:".length);
    await tmux(["send-keys", "-t", target, "-l", line]);
    await tmux(["send-keys", "-t", target, "Enter"]);
  }

  async function events(): Promise<FakeEvent[]> {
    const raw = await readFile(env.FAKE_CLAUDE_EVENT_LOG!, "utf8").catch(() => "");
    return raw.split("\n").filter((line) => line.endsWith("}")).map((line) => JSON.parse(line) as FakeEvent);
  }

  /** Everything the agents received from a terminal so far. */
  const received = async () => (await events()).filter((e) => e.event === "prompt_received" || e.event === "esc_received");

  const row = async (terminalId: string) =>
    (await call(muxOverviewRpc, {})).workspaces.flatMap((w) => w.tabs.flatMap((t) => t.agents)).find((a) => a.terminalId === terminalId);

  async function startAgent(terminalId: string): Promise<void> {
    await typeInTerminal(terminalId, `"${claudeBin}"`);
    await waitFor("idle agent in the pane", async () => {
      const agent = await row(terminalId);
      return agent?.kind === "claude" && (agent.status === "idle" || agent.status === "done") ? true : undefined;
    });
  }

  async function sayInTerminal(terminalId: string, text: string): Promise<void> {
    await typeInTerminal(terminalId, text);
    await waitFor(`turn "${text}"`, async () =>
      (await events()).some((e) => e.event === "turn_completed" && e.text === text) ? true : undefined);
  }

  /** Ids of every chat bound to the pane, read-only ones included. */
  async function chatsOf(terminalId: string): Promise<string[]> {
    const { entries } = await client.fetchAgents();
    return entries
      .map((entry) => entry.agent)
      .filter((agent) => (agent.metadata as { mux?: { terminalId?: string } } | undefined)?.mux?.terminalId === terminalId)
      .map((agent) => agent.id);
  }

  const showsText = (page: Page, text: string) =>
    waitFor(`"${text}" on the page`, async () =>
      (await page.evaluate<string>("document.body ? document.body.innerText : ''")).includes(text) ? true : undefined);

  async function openPane(title: string, terminalId: string): Promise<string> {
    await tmux(["select-pane", "-t", terminalId.slice("tmux:".length), "-T", title]);
    await startAgent(terminalId);
    const chat = await client.createAgent({
      provider: "mux-claude", cwd: workDir, title, providerOptions: { [MUX_BIND_OPTION]: { terminalId, paneId: terminalId } },
    });
    return chat.id;
  }

  beforeAll(async () => {
    await mkdir(SCREENSHOT_DIR, { recursive: true });
    root = await realpath(await mkdtemp("/tmp/pmx-fe-c-"));
    paseoHome = join(root, "p");
    workDir = join(root, "work");
    daemonLog = join(root, "daemon.log");
    const binDir = join(root, "bin");
    // Paseo's own Claude provider looks on the daemon's PATH; the fake is only ever launched by path in a pane.
    const stubBinDir = join(root, "stubs");
    for (const dir of [paseoHome, workDir, binDir, stubBinDir, ...["gates", "h", "r", "s", "c", "d", "k"].map((name) => join(root, name))]) {
      await mkdir(dir, { recursive: true });
    }
    const nodeLink = join(binDir, "node");
    await symlink(process.execPath, nodeLink);
    claudeBin = join(binDir, "claude");
    const fakeSource = await readFile(join(PLUGIN_DIR, "test", "support", "fake-claude.cjs"), "utf8");
    await writeFile(claudeBin, `#!${nodeLink}\n${fakeSource}`, "utf8");
    await chmod(claudeBin, 0o755);
    await writeRexUnreachableStub(stubBinDir);
    await writeUnavailableAgentCliStubs(stubBinDir);

    const port = await allocateFreePort();
    origin = `http://127.0.0.1:${port}`;
    env = buildSandboxEnv(root, paseoHome, port, stubBinDir);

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

    client = createHostClient(`ws://127.0.0.1:${port}`, { clientId: "paseo-mux-frontend-current-chat-e2e", clientType: "cli" });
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
        rexBin: join(root, "no-rex"),
      },
    })) as { status: string };
    expect(saved.status).toBe("saved");

    await waitFor("mux-claude provider registered", async () => {
      const snap = await client.getProvidersSnapshot();
      return snap.entries.some((e) => String(e.provider) === "mux-claude") ? true : undefined;
    });

    const ws = await call(muxWorkspaceCreateRpc, { cwd: workDir, label: "current-ws", backend: "tmux" });
    desktopPane = ws.terminalId!;
    phonePane = (await call(muxPaneCreateRpc, { workspaceId: ws.workspaceId })).terminalId;
    browser = await chromium.launch({ executablePath: chromiumExe!, headless: true, args: ["--no-sandbox"] });
  }, 180_000);

  afterAll(async () => {
    const problems: string[] = [];
    await desktop?.context().close().catch(() => {});
    await phone?.context().close().catch(() => {});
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

  it("desktop: after /new, a double click opens one chat with the new session's history, and nothing reaches the terminal", async () => {
    const oldChat = await openPane("E2E Desk", desktopPane);
    await sayInTerminal(desktopPane, "before-new");

    const context = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
    desktop = await openIsolatedPage(context, origin);
    const page = desktop;
    browserLogs.attachPage(page, "desktop-current-chat");
    await approvePluginIfPrompted(page);
    await page.getByTestId("sidebar-project-workspace-list-scroll").getByText("work", { exact: true }).last().click();
    const oldTab = page.getByTestId(`workspace-tab-agent_${oldChat}`);
    await oldTab.click();
    await showsText(page, "echo: before-new");
    expect(await pillOf(page).count()).toBe(0);

    await typeInTerminal(desktopPane, "/new");
    await sayInTerminal(desktopPane, "after-new");
    await showsText(page, "The native session changed");
    await pillOf(page).waitFor({ state: "visible", timeout: 20_000 });
    await page.screenshot({ path: join(SCREENSHOT_DIR, "c01-current-chat-pill-1280.png") });

    const before = await received();
    await pillOf(page).dblclick();
    await showsText(page, "echo: after-new");
    const chats = await chatsOf(desktopPane);
    expect(chats).toHaveLength(2);
    const newChat = chats.find((id) => id !== oldChat)!;
    await page.getByTestId(`workspace-tab-agent_${newChat}`).waitFor({ state: "visible", timeout: 15_000 });
    expect(await received()).toEqual(before);
    await page.screenshot({ path: join(SCREENSHOT_DIR, "c02-current-chat-opened-1280.png") });

    // The old chat is still read-only and leads to the same chat again; the new one takes messages.
    await oldTab.click();
    await showsText(page, "echo: before-new");
    await pillOf(page).click();
    await showsText(page, "echo: after-new");
    expect(await chatsOf(desktopPane)).toHaveLength(2);
    expect(await received()).toEqual(before);
    await client.sendMessage(newChat, "from-paseo");
    await showsText(page, "echo: from-paseo");
  }, 150_000);

  it("phone: offered once the agent runs again after an exit, never for a bare shell or a closed pane", async () => {
    const oldChat = await openPane("E2E Phone", phonePane);
    const context = await browser!.newContext({
      viewport: { width: 393, height: 852 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true,
    });
    phone = await openIsolatedPage(context, origin);
    const page = phone;
    browserLogs.attachPage(page, "phone-current-chat");
    await approvePluginIfPrompted(page);
    await page.getByTestId("menu-button").click();
    await page.getByTestId("plugin-sidebar-paseo-mux-mux-agents").click();
    // A phone starts with the idle agents folded away.
    await page.locator("[aria-label^='Idle, ']:visible").first().tap();
    const chatRow = page.locator("button[aria-label*='E2E Phone']:visible, [role='button'][aria-label*='E2E Phone']:visible").first();
    await chatRow.waitFor({ state: "visible", timeout: 20_000 });
    await chatRow.tap();

    await typeInTerminal(phonePane, "EXIT_NOW");
    await showsText(page, "Claude Code agent unavailable");
    // Longer than one check interval of the pill.
    await page.waitForTimeout(7_000);
    expect(await pillOf(page).count()).toBe(0);

    await startAgent(phonePane);
    await sayInTerminal(phonePane, "after-restart");
    await pillOf(page).waitFor({ state: "visible", timeout: 20_000 });
    const box = await pillOf(page).boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(393 + 1);
    expect(box!.y + box!.height).toBeLessThanOrEqual(852);
    expect(await page.evaluate<number>("document.documentElement.scrollWidth")).toBeLessThanOrEqual(393);
    await page.screenshot({ path: join(SCREENSHOT_DIR, "c03-current-chat-pill-393.png") });

    const before = await received();
    await pillOf(page).tap();
    await showsText(page, "echo: after-restart");
    const chats = await chatsOf(phonePane);
    expect(chats).toHaveLength(2);
    expect(chats).toContain(oldChat);
    expect(await received()).toEqual(before);
    await page.screenshot({ path: join(SCREENSHOT_DIR, "c04-current-chat-opened-393.png") });

    await tmux(["kill-pane", "-t", phonePane.slice("tmux:".length)]);
    await waitFor("the chat of the closed pane to go read-only", async () => {
      const { entries } = await client.fetchAgents();
      return entries.filter(({ agent }) =>
        chats.includes(agent.id) && (agent.metadata as { mux?: { outcome?: string } } | undefined)?.mux?.outcome === "readonly",
      ).length === 2 ? true : undefined;
    });
    await page.waitForTimeout(7_000);
    expect(await pillOf(page).count()).toBe(0);
  }, 150_000);

  it("keeps browser, plugin, and daemon logs clean", async () => {
    browserLogs.assertClean();
    assertPluginLogsClean(await client.getPluginLogs(PLUGIN_ID));
    await assertDaemonLogClean({ paseoHome, daemonOutPath: daemonLog });
  }, 30_000);
});
