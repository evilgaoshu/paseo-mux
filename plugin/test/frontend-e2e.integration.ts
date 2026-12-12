/**
 * Real Paseo frontend end-to-end gate (Issue #180, Stage 3.2):
 * launches an isolated `paseo daemon` with its built-in Web UI (`PASEO_WEB_UI_ENABLED=true` on an ephemeral
 * `127.0.0.1:<port>`), installs this plugin (staged without `node_modules`), backs it with real isolated `tmux` and
 * `herdr-core`, and drives the real Paseo frontend in headless Playwright Chromium across both `1280×800` desktop and
 * `390×844` mobile viewports.
 *
 * Hard constraints:
 * - Zero LLM tokens (uses POSIX process stubs and Stage 2.1 recorded TUI frames).
 * - Strict isolation: never touches `~/.paseo`, `:6767`, user's tmux/herdr-core/Rex servers, or user agent configs.
 * - Gating assertions rely strictly on DOM state and `boundingBox()` geometry; screenshots are saved as review
 *   artifacts only (default `plugin/test-results/e2e-frontend-screenshots/` or `PASEO_MUX_E2E_SCREENSHOT_DIR`).
 * - Skips cleanly locally when `paseo`, `tmux`, `herdr-core`, or Chromium is absent, unless `PASEO_MUX_E2E_REQUIRED=1`
 *   (CI), which turns any missing prerequisite into an explicit failure.
 */
import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, openSync, readdirSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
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
import { muxOverviewRpc, muxPaneCreateRpc, muxWorkspaceCreateRpc } from "../shared/rpc.js";
import { UPSTREAM_BASELINES } from "../server/compat.js";

const execFileAsync = promisify(execFile);

type DaemonClient = ReturnType<typeof createHostClient>;

const PLUGIN_ID = "paseo-mux";
const SETTINGS_ID = "mux-connection";
const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TRUST_FIXTURE_PATH = join(PLUGIN_DIR, "test", "fixtures", "tui", "claude", "trust-prompt-allow.00-initial.screen.txt");
const SCREENSHOT_DIR = resolve(
  process.env.PASEO_MUX_E2E_SCREENSHOT_DIR?.trim() || join(PLUGIN_DIR, "test-results", "e2e-frontend-screenshots"),
);
const PINNED_PASEO_VERSION = process.env.PASEO_MUX_E2E_PASEO_VERSION?.trim() || UPSTREAM_BASELINES.paseo.version;
const PASEO_BIN = process.env.PASEO_MUX_E2E_PASEO_BIN?.trim() || "paseo";
const STRICT_VERSION = process.env.PASEO_MUX_E2E_STRICT_VERSION === "1";
const REQUIRED = process.env.PASEO_MUX_E2E_REQUIRED === "1";

function probeBinaryVersion(bin: string, args: string[]): string | null {
  const res = spawnSync(bin, args, { encoding: "utf8", timeout: 10_000 });
  if (res.error !== undefined || res.status !== 0) return null;
  return (res.stdout || res.stderr || "").trim();
}

function resolveHerdrCoreBin(): string | null {
  const candidates = [
    process.env.PASEO_MUX_E2E_HC_BIN?.trim(),
    "herdr-core",
    join(homedir(), ".local", "bin", "herdr-core"),
  ].filter((value): value is string => Boolean(value));
  for (const candidate of candidates) {
    if (probeBinaryVersion(candidate, ["--version"]) !== null) return candidate;
  }
  return null;
}

function scanPlaywrightCacheForChromium(cacheRoot: string): string | null {
  if (!existsSync(cacheRoot)) return null;
  let entries: string[];
  try {
    entries = readdirSync(cacheRoot).sort().reverse();
  } catch {
    return null;
  }
  const relativeCandidates = [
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
    for (const rel of relativeCandidates) {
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
  const systemCandidates = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
  ];
  for (const candidate of systemCandidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

const paseoVersion = probeBinaryVersion(PASEO_BIN, ["--version"]);
const hasPaseo = paseoVersion !== null;
const hasTmux = probeBinaryVersion("tmux", ["-V"]) !== null;
const herdrCoreBin = resolveHerdrCoreBin();
const chromiumExe = resolveChromiumExecutable();
const missingPrereqs: string[] = [];
if (!hasPaseo) missingPrereqs.push(`paseo (${PASEO_BIN})`);
if (!hasTmux) missingPrereqs.push("tmux");
if (!herdrCoreBin) missingPrereqs.push("herdr-core");
if (!chromiumExe) missingPrereqs.push("Chromium (run `npx playwright install --with-deps chromium`)");
const runnable = missingPrereqs.length === 0;

if (!runnable && REQUIRED) {
  throw new Error(`PASEO_MUX_E2E_REQUIRED=1 but missing prerequisites: ${missingPrereqs.join(", ")}`);
}

/** Env prefixes and names that could point the daemon, backends, or agent stubs at real user state. */
const LEAKY_ENV_PREFIXES = ["PASEO_", "HC_", "HERDR_", "REX_", "TMUX", "CLAUDE_CODE_", "ANTIGRAVITY_"];
const LEAKY_ENV_NAMES = [
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "PI_CODING_AGENT_DIR",
  "AGY_DATA_DIR",
  "ANTHROPIC_MODEL",
];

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
    // Deterministic POSIX shell so tmux panes never invoke host zsh plugins (e.g. gitstatusd).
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
    HC_SESSION: "s",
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

async function waitFor<T>(label: string, probe: () => Promise<T | undefined> | T | undefined, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, 200));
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

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function readPageText(page: Page): Promise<string> {
  return await page.evaluate<string>("document.body ? document.body.innerText : ''");
}

async function preparePage(context: BrowserContext, origin: string, pageErrors: string[]): Promise<Page> {
  const page = await context.newPage();
  page.on("pageerror", (error) => {
    pageErrors.push(error.message);
  });
  // Hard guardrail: block any attempt to reach a developer's default Paseo daemon on :6767.
  await page.route(/:(6767)\b/, (route) => route.abort());
  await page.routeWebSocket(/:(6767)\b/, async (ws) => {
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

async function approvePluginIfPrompted(page: Page, screenshotPath?: string): Promise<boolean> {
  const approvalSheet = page.getByTestId("plugin-execution-approval");
  const visible = await approvalSheet
    .waitFor({ state: "visible", timeout: 25_000 })
    .then(() => true)
    .catch(() => false);
  if (!visible) return false;
  if (screenshotPath) {
    await page.screenshot({ path: screenshotPath });
  }
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  await approvalSheet.waitFor({ state: "detached", timeout: 15_000 });
  return true;
}

async function openMuxOverview(page: Page, expectedWorkspaceLabel: string): Promise<void> {
  const muxSidebar = page.getByTestId("plugin-sidebar-paseo-mux-mux-agents");
  const isNarrow = (page.viewportSize()?.width ?? 1280) < 768;
  if (!(await muxSidebar.isVisible().catch(() => false))) {
    // On narrow mobile viewports (390×844), open the sidebar drawer via the menu button first.
    const menuBtn = page.getByTestId("menu-button");
    await menuBtn.waitFor({ state: "visible", timeout: 15_000 });
    await menuBtn.click();
    await muxSidebar.waitFor({ state: "visible", timeout: 15_000 });
  }
  await muxSidebar.click();
  if (isNarrow) {
    // Wait for the mobile navigation drawer to finish dismissing (or close it explicitly if it stays pinned).
    const drawerClose = page.locator("button[aria-label='Close'], [role='button'][aria-label='Close']").first();
    await page.waitForTimeout(400);
    if (await drawerClose.isVisible().catch(() => false)) {
      const box = await drawerClose.boundingBox();
      if (box && box.y < 100 && box.x < 250) {
        await drawerClose.click().catch(() => {});
        await page.waitForTimeout(300);
      }
    }
  }
  await page.getByText(expectedWorkspaceLabel, { exact: false }).first().waitFor({ state: "visible", timeout: 20_000 });
}

interface ActionButtonGeometry {
  label: string;
  buttonWidth: number;
  buttonLeft: number;
  buttonRight: number;
  textLeft: number;
  textRight: number;
  textScrollWidth: number;
  textClientWidth: number;
}

interface MobileSheetGeometry {
  viewportWidth: number;
  docScrollWidth: number;
  buttons: ActionButtonGeometry[];
  noticeHeadings: string[];
}

describe.skipIf(!runnable)("real Paseo frontend Playwright E2E (test:e2e:frontend)", () => {
  let root: string;
  let paseoHome: string;
  let workDir: string;
  let daemonLog: string;
  let env: NodeJS.ProcessEnv;
  let port: number;
  let origin: string;
  let daemon: ChildProcess | undefined;
  let client: DaemonClient;
  let browser: Browser | undefined;
  let desktopContext: BrowserContext | undefined;
  let desktopPage: Page;
  const pageErrors: string[] = [];
  const trackedHcPids = new Set<number>();

  let tmuxWorkspaceId: string;
  let agyPaneId: string;
  let piPaneId: string;
  let claudeTrustPaneId: string;
  let shellPaneId: string;
  let agyAgentId: string;
  let trustAgentId: string;

  const invoke = (method: string, input: unknown) => client.invokePluginRpc(PLUGIN_ID, method, input);
  const call = async <I extends ZodType, O extends ZodType>(contract: PluginRpcContract<I, O>, input: z.input<I>): Promise<z.output<O>> =>
    contract.output.parse(await invoke(contract.name, contract.input.parse(input))) as z.output<O>;
  const tmux = (args: string[]) => execFileAsync("tmux", args, { env, timeout: 10_000 });
  const shot = (filename: string) => join(SCREENSHOT_DIR, filename);

  async function writeSettings(patch: Record<string, unknown>): Promise<void> {
    const read = (await invoke(`settings.${SETTINGS_ID}.read`, {})) as { revision: string; values: Record<string, unknown> };
    const saved = (await invoke(`settings.${SETTINGS_ID}.write`, {
      revision: read.revision,
      values: { ...read.values, ...patch },
    })) as { status: string };
    expect(saved.status).toBe("saved");
  }

  async function recordHcPids(): Promise<void> {
    if (!herdrCoreBin) return;
    try {
      const { stdout } = await execFileAsync(herdrCoreBin, ["server", "status", "--json"], { env, timeout: 5_000 });
      const parsed = JSON.parse(stdout) as { pid?: number; holders?: Array<{ pid?: number }> };
      if (typeof parsed.pid === "number" && parsed.pid > 0) trackedHcPids.add(parsed.pid);
      for (const holder of parsed.holders ?? []) {
        if (typeof holder?.pid === "number" && holder.pid > 0) trackedHcPids.add(holder.pid);
      }
    } catch {
      // Server already stopped.
    }
  }

  beforeAll(async () => {
    // Version alignment check against the pinned CI baseline (`UPSTREAM_BASELINES.paseo.version` in `server/compat.ts`).
    if (paseoVersion && paseoVersion !== PINNED_PASEO_VERSION) {
      const message = `Paseo CLI version mismatch: running ${paseoVersion} (${PASEO_BIN}), pinned baseline is ${PINNED_PASEO_VERSION}. Set PASEO_MUX_E2E_PASEO_BIN or PASEO_WEB_UI_DIST_DIR to align.`;
      if (STRICT_VERSION) throw new Error(message);
      console.warn(`[test:e2e:frontend] WARNING: ${message}`);
    }

    await mkdir(SCREENSHOT_DIR, { recursive: true });
    // Keep root path short so macOS Unix sockets (`TMUX_TMPDIR`, `herdr-core`) stay under the 104-byte sun_path cap.
    root = await realpath(await mkdtemp("/tmp/pmx-fe-"));
    paseoHome = join(root, "paseo");
    workDir = join(root, "work");
    const binDir = join(root, "bin");
    daemonLog = join(root, "daemon.out");

    for (const dir of [
      paseoHome,
      workDir,
      binDir,
      join(root, "h", ".codex"),
      join(root, "h", ".claude"),
      join(root, "r"),
      join(root, "s"),
      join(root, "c", "herdr-core"),
      join(root, "d"),
      join(root, "k"),
    ]) {
      await mkdir(dir, { recursive: true });
    }

    await writeFile(join(root, "c", "herdr-core", "config.toml"), 'notes = false\nshell = ["/bin/sh"]\n', "utf8");

    // Sanitized Codex model cache so Codex (Mux) exposes models + thinking levels in sandbox HOME (zero tokens).
    await writeFile(
      join(root, "h", ".codex", "models_cache.json"),
      JSON.stringify({
        models: [
          {
            slug: "gpt-5.4-codex",
            display_name: "GPT-5.4 Codex",
            visibility: "list",
            priority: 1,
            context_window: 272_000,
            default_reasoning_level: "medium",
            supported_reasoning_levels: ["low", "medium", "high", "xhigh"],
          },
        ],
      }),
      "utf8",
    );

    // Zero-LLM POSIX `agy` stub for cold-start model catalog (`agy models`) and `--version`.
    const agyStub = join(binDir, "agy");
    await writeFile(
      agyStub,
      `#!/bin/sh
case "$1" in
  models)
    printf 'gemini-pro-low\\tGemini Pro (Low)\\n'
    printf 'gemini-pro-high\\tGemini Pro (High)\\n'
    printf 'claude-sonnet-medium\\tClaude Sonnet (Medium)\\n'
    exit 0
    ;;
  --version)
    echo "agy 0.0.0-e2e"
    exit 0
    ;;
  *)
    sleep 300
    ;;
esac
`,
      "utf8",
    );
    chmodSync(agyStub, 0o755);

    port = await allocateFreePort();
    origin = `http://127.0.0.1:${port}`;
    env = buildSandboxEnv(root, paseoHome, port, binDir);

    await writeFile(
      join(paseoHome, "config.json"),
      `${JSON.stringify({
        version: 1,
        pluginsEnabled: true,
        features: { webUi: { enabled: true }, dictation: { enabled: false }, voiceMode: { enabled: false } },
        daemon: { listen: `127.0.0.1:${port}`, relay: { enabled: false }, usage: { enabled: false } },
      }, null, 2)}\n`,
      "utf8",
    );

    // Start isolated herdr-core so BOTH herdr-core and tmux are reachable for `+ New` Backend selector testing.
    const { stdout: hcStartOut } = await execFileAsync(herdrCoreBin!, ["server", "start", "--json"], { env, timeout: 10_000 });
    const hcStarted = JSON.parse(hcStartOut) as { pid?: number; socket_path?: string };
    if (typeof hcStarted.pid === "number" && hcStarted.pid > 0) trackedHcPids.add(hcStarted.pid);
    env.HC_SOCKET = hcStarted.socket_path || join(root, "r", "herdr-core", "s.sock");

    const out = openSync(daemonLog, "a");
    daemon = spawn(PASEO_BIN, ["daemon", "run", "--home", paseoHome], {
      env,
      cwd: root,
      stdio: ["ignore", out, out],
      detached: true,
    });
    closeSync(out);
    let daemonExited: string | null = null;
    daemon.once("exit", (code, signal) => {
      daemonExited = `code=${code} signal=${signal}`;
    });

    const html = await waitFor(
      "daemon HTTP Web UI",
      async () => {
        if (daemonExited) throw new Error(`paseo daemon exited early (${daemonExited})`);
        const response = await fetch(origin, { signal: AbortSignal.timeout(1_000) });
        if (!response.ok) return undefined;
        const body = await response.text();
        return body.includes("<html") ? body : undefined;
      },
      60_000,
    ).catch(async (error) => {
      const log = await readFile(daemonLog, "utf8").catch(() => "");
      throw new Error(`${(error as Error).message}\n${log}`);
    });
    expect(html).toContain("__PASEO_INITIAL_DAEMON_CONNECTION__");

    client = createHostClient(`ws://127.0.0.1:${port}`, { clientId: "paseo-mux-frontend-e2e", clientType: "cli" });
    await waitFor("daemon WebSocket connection", async () => {
      await client.connect();
      return true;
    });

    // Stage plugin without `node_modules` so the daemon compiles the exact distribution graph (#152).
    const staged = join(root, "plugin-src");
    await cp(PLUGIN_DIR, staged, { recursive: true, filter: (src) => basename(src) !== "node_modules" });
    const installed = await client.installDirectoryPlugin(staged);
    expect(installed).toMatchObject({ id: PLUGIN_ID, enabled: true, status: "running" });
    expect(installed.error ?? null).toBeNull();

    // Disable Rex via an absent sandbox path so macOS hosts with `/Applications/Rex.app` never spawn host Rex daemons.
    await writeSettings({ backendMode: "auto", defaultLaunchBackend: "auto", rexBin: join(root, "bin", "no-rex") });

    await waitFor("mux providers registered", async () => {
      const snap = await client.getProvidersSnapshot();
      const ids = snap.entries.map((entry) => String(entry.provider));
      return ["mux-agy", "mux-claude", "mux-codex", "mux-pi"].every((id) => ids.includes(id)) ? ids : undefined;
    });

    // Create one real isolated tmux workspace with 4 panes:
    // 0: zero-LLM `agy` stub (bound to E2E Agy Chat for Composer `/sw` & `hello /sw` + existing chat tab precondition)
    // 1: zero-LLM `pi` stub (local Pi without companion for 390px PaneSheet layout & no-duplicate-banner assertion)
    // 2: zero-LLM `claude` stub showing Stage 2.1 recorded workspace-trust frame (triggers real TUI approval card!)
    // 3: plain `/bin/sh` pane (for inline `×` close confirmation & `Open terminal`)
    const ws = await call(muxWorkspaceCreateRpc, { cwd: workDir, label: "e2e-ws", backend: "tmux" });
    tmuxWorkspaceId = ws.workspaceId;
    agyPaneId = ws.terminalId!;
    const p1 = await call(muxPaneCreateRpc, { workspaceId: tmuxWorkspaceId });
    piPaneId = p1.terminalId;
    const p2 = await call(muxPaneCreateRpc, { workspaceId: tmuxWorkspaceId });
    claudeTrustPaneId = p2.terminalId;
    const p3 = await call(muxPaneCreateRpc, { workspaceId: tmuxWorkspaceId });
    shellPaneId = p3.terminalId;

    // Seed a zero-LLM Claude Code transcript so `E2E Trust Approval` reports a concrete runtime model (`claude-opus-4-6`)
    // for declarative `mux-model` pill + read-only popover verification (#194/#195).
    const claudeSessionsDir = join(root, "h", ".claude", "sessions");
    const claudeProjectDir = join(root, "h", ".claude", "projects", workDir.replace(/[^A-Za-z0-9]/g, "-"));
    await mkdir(claudeSessionsDir, { recursive: true });
    await mkdir(claudeProjectDir, { recursive: true });
    const claudeSessionId = "e2e-claude-session-1";
    await writeFile(
      join(claudeProjectDir, `${claudeSessionId}.jsonl`),
      `${JSON.stringify({
        type: "assistant",
        uuid: "a1",
        parentUuid: null,
        timestamp: "2026-10-01T10:00:01.000Z",
        message: {
          id: "msg-e2e-1",
          role: "assistant",
          model: "claude-opus-4-6",
          content: [{ type: "text", text: "Ready." }],
          stop_reason: "end_turn",
        },
      })}\n`,
      "utf8",
    );

    // Launch zero-LLM process stubs in panes 0, 1, 2 (argv0 sets detected harness without calling any real CLI/LLM).
    await tmux(["send-keys", "-t", agyPaneId.slice("tmux:".length), "bash -c 'exec -a agy /bin/sleep 300'", "Enter"]);
    await tmux(["send-keys", "-t", piPaneId.slice("tmux:".length), "bash -c 'exec -a pi /bin/sleep 300'", "Enter"]);
    const trustScreenCopy = join(root, "claude-trust.screen.txt");
    await cp(TRUST_FIXTURE_PATH, trustScreenCopy);
    await tmux([
      "send-keys",
      "-t",
      claudeTrustPaneId.slice("tmux:".length),
      `bash -c 'printf "{\\"pid\\":%s,\\"sessionId\\":\\"${claudeSessionId}\\"}\\n" "$$" > "${claudeSessionsDir}/$$.json"; printf "\\033[2J\\033[H"; cat "${trustScreenCopy}"; exec -a claude /bin/sleep 300'`,
      "Enter",
    ]);

    await waitFor("stub agy, pi, and claude panes detected by mux.overview", async () => {
      const overview = await call(muxOverviewRpc, {});
      const agents = overview.workspaces.flatMap((w) => w.tabs.flatMap((t) => t.agents));
      const agy = agents.find((a) => a.terminalId === agyPaneId && a.kind === "agy");
      const pi = agents.find((a) => a.terminalId === piPaneId && a.kind === "pi");
      const claude = agents.find((a) => a.terminalId === claudeTrustPaneId && a.kind === "claude");
      return agy && pi && claude ? true : undefined;
    }, 20_000);

    // Bind zero-LLM Paseo chats to the `agy` and `claude` panes in the SAME Paseo workspace so `work` has existing chat tabs.
    const agyAgent = await client.createAgent({
      provider: "mux-agy",
      cwd: workDir,
      title: "E2E Agy Chat",
      providerOptions: { muxBind: { terminalId: agyPaneId } },
    });
    agyAgentId = agyAgent.id;
    const trustAgent = await client.createAgent({
      provider: "mux-claude",
      cwd: workDir,
      workspaceId: agyAgent.workspaceId,
      title: "E2E Trust Approval",
      providerOptions: { muxBind: { terminalId: claudeTrustPaneId } },
    });
    trustAgentId = trustAgent.id;

    browser = await chromium.launch({
      executablePath: chromiumExe!,
      headless: true,
      args: ["--no-sandbox"],
    });
    desktopContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    desktopPage = await preparePage(desktopContext, origin, pageErrors);
  }, 180_000);

  afterAll(async () => {
    const problems: string[] = [];
    await desktopContext?.close().catch(() => {});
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
        await new Promise((r) => setTimeout(r, 500));
        if (groupAlive(pgid)) problems.push("paseo daemon process group survived SIGKILL");
      }
    }

    if (env) {
      await tmux(["kill-server"]).catch(() => {});
      await recordHcPids();
      if (herdrCoreBin) {
        await execFileAsync(herdrCoreBin, ["server", "stop"], { env, timeout: 10_000 }).catch(() => {});
      }
      const hcDeadline = Date.now() + 5_000;
      while ([...trackedHcPids].some(pidAlive) && Date.now() < hcDeadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      for (const pid of trackedHcPids) {
        if (pidAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already exited.
          }
        }
      }
    }

    if (root) {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      if (existsSync(root)) problems.push(`sandbox ${root} was not removed`);
    }
    if (problems.length > 0) throw new Error(problems.join("; "));
  }, 60_000);

  it("loads Paseo Web UI, approves paseo-mux, and exposes non-empty models with thinking levels for Claude, Codex, and Antigravity (Mux)", async () => {
    const approved = await approvePluginIfPrompted(desktopPage, shot("01-plugin-approval-1280.png"));
    expect(approved).toBe(true);

    // Open New Workspace view to exercise Paseo's real model & thinking-level selector (PR #167).
    const newWsBtn = desktopPage.getByTestId("sidebar-global-new-workspace");
    if (await newWsBtn.isVisible().catch(() => false)) {
      await newWsBtn.click();
    }
    const selectModelBtn = desktopPage.getByText("Select model", { exact: false }).first();
    await selectModelBtn.waitFor({ state: "visible", timeout: 20_000 });
    await selectModelBtn.click();

    for (const [providerLabel, expectedModel] of [
      ["Claude Code (Mux)", "Claude Sonnet"],
      ["Codex (Mux)", "GPT-5.4 Codex"],
      ["Antigravity (Mux)", "Gemini Pro"],
    ] as const) {
      await desktopPage.getByText(providerLabel, { exact: false }).first().click();
      await waitFor(
        `${providerLabel} model list to contain ${expectedModel}`,
        async () => {
          const text = await readPageText(desktopPage);
          return text.includes(expectedModel) ? true : undefined;
        },
        15_000,
      );
    }

    // Select Gemini Pro under Antigravity (Mux) and verify thinking-level selector appears.
    await desktopPage.getByText("Gemini Pro", { exact: false }).first().click();
    await waitFor(
      "thinking level selector visible after picking Antigravity (Mux) model",
      async () => {
        const text = await readPageText(desktopPage);
        return /\b(Low|Medium|High)\b/.test(text) ? true : undefined;
      },
      10_000,
    );

    // Declarative Mux composer pills must NOT appear on non-Mux / New Workspace draft composers (#194).
    expect(await desktopPage.getByTestId("plugin-composer-pill-paseo-mux-mux-home").count()).toBe(0);
    expect(await desktopPage.getByTestId("plugin-composer-pill-paseo-mux-mux-model").count()).toBe(0);
  }, 90_000);

  it("shows /swarm in composer autocomplete for both start-of-line `/sw` and mid-line `hello /sw` (PR #169)", async () => {
    const wsRow = desktopPage.getByTestId("sidebar-project-workspace-list-scroll").getByText("work", { exact: true }).last();
    await wsRow.waitFor({ state: "visible", timeout: 15_000 });
    await wsRow.click();

    const agyTab = desktopPage.getByTestId(`workspace-tab-agent_${agyAgentId}`);
    await agyTab.waitFor({ state: "visible", timeout: 15_000 });
    await agyTab.click();

    // Declarative `mux-home` pill renders on live Mux chats; `mux-model` stays hidden on `native-default` (#194).
    const agyHomePill = desktopPage.getByTestId("plugin-composer-pill-paseo-mux-mux-home");
    await agyHomePill.waitFor({ state: "visible", timeout: 15_000 });
    // biome-ignore lint/performance/useDomNodeTextContent: Playwright Locator.innerText() reads visible rendered text.
    expect((await agyHomePill.innerText()).trim()).toBe("Mux");
    expect(await desktopPage.getByTestId("plugin-composer-pill-paseo-mux-mux-model").count()).toBe(0);

    const composer = desktopPage.locator("textarea").first();
    await composer.waitFor({ state: "visible", timeout: 15_000 });
    await composer.click();

    // Start-of-line `/sw`
    await composer.fill("/sw");
    await waitFor(
      "start-of-line `/sw` popover to show `/swarm`",
      async () => {
        const text = await readPageText(desktopPage);
        return text.includes("/swarm") && text.includes("Launch or coordinate a multi-agent swarm") ? true : undefined;
      },
      10_000,
    );

    // Mid-line `hello /sw` (requires `/swarm` to have `kind: "skill"`, PR #169)
    await composer.fill("hello /sw");
    await waitFor(
      "mid-line `hello /sw` popover to show `/swarm` as a Skill",
      async () => {
        const text = await readPageText(desktopPage);
        return text.includes("/swarm") && text.includes("Launch or coordinate a multi-agent swarm") && /\bSkill\b/.test(text)
          ? true
          : undefined;
      },
      10_000,
    );
    await composer.fill("");
  }, 60_000);

  it("renders a native TUI approval card in chat from a recorded workspace-trust frame and captures screenshot", async () => {
    const trustTab = desktopPage.getByTestId(`workspace-tab-agent_${trustAgentId}`);
    await trustTab.waitFor({ state: "visible", timeout: 15_000 });
    await trustTab.click();

    // `paseo-mux` polls the stub claude pane containing `trust-prompt-allow.00-initial.screen.txt` and surfaces Paseo's permission card.
    await waitFor(
      "real TUI workspace-trust approval card in chat",
      async () => {
        const text = await readPageText(desktopPage);
        const hasPrompt = text.includes("Yes, I trust this folder") || text.includes("Quick safety check") || text.includes("trust this folder");
        return hasPrompt ? true : undefined;
      },
      20_000,
    ).catch(async (error) => {
      // Tell a missing server-side permission apart from a card the page did not render.
      await desktopPage.screenshot({ path: shot("02-tui-approval-card-1280-FAILED.png") }).catch(() => {});
      const agent = await client.fetchAgent({ agentId: trustAgentId }).catch((e) => ({ fetchError: String(e) }));
      const screen = await tmux(["capture-pane", "-p", "-t", claudeTrustPaneId.slice("tmux:".length)]).catch((e) => String(e));
      throw new Error(
        `${(error as Error).message}\n--- agent ---\n${JSON.stringify(agent, null, 2)}\n--- pane ---\n${JSON.stringify(screen)}` +
          `\n--- page ---\n${await readPageText(desktopPage).catch(String)}`,
      );
    });
    await desktopPage.screenshot({ path: shot("02-tui-approval-card-1280.png") });

    // Verify declarative `mux-home` and `mux-model` pills on the Mux Claude chat (#194/#195):
    // `mux-model` sits after `mux-home`, renders with NO dropdown chevron SVG, and opens a read-only info popover.
    const homePill = desktopPage.locator("[data-testid='plugin-composer-pill-paseo-mux-mux-home']:visible");
    const modelPill = desktopPage.locator("[data-testid='plugin-composer-pill-paseo-mux-mux-model']:visible");
    await homePill.waitFor({ state: "visible", timeout: 15_000 });
    await modelPill.waitFor({ state: "visible", timeout: 15_000 });
    // biome-ignore lint/performance/useDomNodeTextContent: Playwright Locator.innerText() reads visible rendered text.
    expect((await modelPill.innerText()).trim()).toBe("claude-opus-4-6");
    const homeBox = await homePill.boundingBox();
    const modelBox = await modelPill.boundingBox();
    expect(homeBox).not.toBeNull();
    expect(modelBox).not.toBeNull();
    expect(modelBox!.x).toBeGreaterThan(homeBox!.x);
    expect(await modelPill.locator("svg").count()).toBe(1);

    await modelPill.click();
    const modelPopover = desktopPage.getByTestId("plugin-composer-pill-paseo-mux-mux-model-popover");
    await modelPopover.waitFor({ state: "visible", timeout: 10_000 });
    // biome-ignore lint/performance/useDomNodeTextContent: Playwright Locator.innerText() reads visible rendered text.
    const popoverText = await modelPopover.innerText();
    expect(popoverText).toContain("Active model");
    expect(popoverText).toContain("claude-opus-4-6");
    expect(popoverText).toContain("Use Paseo's model picker to change models.");
    expect(await modelPopover.locator("[aria-disabled='true'], [role='menuitem']").count()).toBe(0);
    await desktopPage.keyboard.press("Escape");
    await modelPopover.waitFor({ state: "detached", timeout: 10_000 });
  }, 60_000);

  it("switches to active `paseo/terminal` tab and displays `.xterm` when clicking Open terminal on a workspace with an existing chat tab (PR #175)", async () => {
    // Clicking the declarative `mux-home` composer pill opens Mux overview directly (#194).
    const homePill = desktopPage.locator("[data-testid='plugin-composer-pill-paseo-mux-mux-home']:visible");
    await homePill.waitFor({ state: "visible", timeout: 10_000 });
    await homePill.click();
    await desktopPage.getByText("e2e-ws", { exact: false }).first().waitFor({ state: "visible", timeout: 20_000 });
    await desktopPage.screenshot({ path: shot("03-overview-1280.png") });

    // `Status: All` lists every pane, plain terminals included: its count is the sum of the other chips, and a search finds
    // the plain shell without switching to the Terminals chip (#192).
    const statusCounts = await desktopPage.evaluate<Record<string, number>>(
      `Object.fromEntries([...document.querySelectorAll("[role='tablist'][aria-label='Status'] [role='tab']")].map((el) => {
        const text = (el.innerText || "").replace(/\\s+/g, " ").trim();
        const match = /^(.*?) ?(\\d+)$/.exec(text);
        return match ? [match[1], Number(match[2])] : [text, NaN];
      }))`,
    );
    const { All: allCount, ...bucketCounts } = statusCounts;
    expect(bucketCounts.Terminals).toBe(1);
    expect(allCount).toBe(Object.values(bucketCounts).reduce((sum, count) => sum + count, 0));
    const searchBox = desktopPage.getByLabel("Search panes");
    await searchBox.fill(shellPaneId);
    await desktopPage.getByText("Antigravity", { exact: true }).first().waitFor({ state: "detached", timeout: 5_000 });
    expect(await desktopPage.getByText("Shell", { exact: true }).first().isVisible()).toBe(true);
    await searchBox.fill("");
    await desktopPage.getByText("Antigravity", { exact: true }).first().waitFor({ state: "visible", timeout: 5_000 });

    const openTermBtn = desktopPage.locator("button, [role='button']").filter({ hasText: /^Open terminal$/ }).last();
    await openTermBtn.waitFor({ state: "visible", timeout: 10_000 });
    await openTermBtn.click();

    const xtermLocator = desktopPage.locator(".xterm, .xterm-screen, .xterm-rows").first();
    await xtermLocator.waitFor({ state: "visible", timeout: 20_000 });
    const xtermBox = await xtermLocator.boundingBox();
    expect(xtermBox).not.toBeNull();
    expect(xtermBox!.width).toBeGreaterThan(100);
    expect(xtermBox!.height).toBeGreaterThan(100);

    // Verify active tab in the workspace tab bar is a terminal tab (`workspace-tab-terminal_*`), not the existing chat tab.
    const tabStates = await desktopPage.evaluate<Array<{ testid: string; selected: string | null }>>(
      `[...document.querySelectorAll("[data-testid^='workspace-tab-']")].map((el) => ({
        testid: el.getAttribute("data-testid") || "",
        selected: el.getAttribute("aria-selected"),
      }))`,
    );
    const activeTerminalTab = tabStates.find((tab) => tab.testid.startsWith("workspace-tab-terminal_") && tab.selected === "true");
    const activeAgentTab = tabStates.find((tab) => tab.testid.startsWith("workspace-tab-agent_") && tab.selected === "true");
    expect(activeTerminalTab).toBeDefined();
    expect(activeAgentTab).toBeUndefined();
  }, 60_000);

  it("keeps Backend selector visible & switchable in `+ New` for an existing workspace (PR #166) and opens only the close confirmation dialog on inline `×` (PR #178)", async () => {
    await openMuxOverview(desktopPage, "e2e-ws");

    // 1. `+ New` selecting an existing workspace (`e2e-ws`) keeps `BACKEND` (`Auto` / `herdr-core` / `tmux`) visible & switchable.
    await desktopPage.locator("button, [role='button']").filter({ hasText: /^\+\s*New$/ }).first().click();
    const dialog = desktopPage.locator("[role='dialog']").first();
    await dialog.waitFor({ state: "visible", timeout: 10_000 });

    await dialog.locator("button, [role='button']").filter({ hasText: "e2e-ws" }).first().click();
    await waitFor(
      "Backend selector visible for existing workspace in NewSheet",
      async () => {
        // biome-ignore lint/performance/useDomNodeTextContent: Playwright Locator.innerText() reads visible rendered text.
        const text = await dialog.innerText();
        return /backend/i.test(text) && text.includes("herdr-core") && text.includes("tmux") ? true : undefined;
      },
      10_000,
    );
    await dialog.locator("button, [role='button']").filter({ hasText: /^herdr-core$/ }).first().click();
    await waitFor(
      "NewSheet target updated after switching backend to herdr-core",
      async () => {
        // biome-ignore lint/performance/useDomNodeTextContent: Playwright Locator.innerText() reads visible rendered text.
        const text = await dialog.innerText();
        return text.includes("on herdr-core instead of adding a tab to e2e-ws") ? true : undefined;
      },
      10_000,
    );
    await desktopPage.screenshot({ path: shot("04-new-sheet-1280.png") });
    await desktopPage.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached", timeout: 10_000 });

    // 2. Inline `×` on a pane row opens ONLY the standalone Close confirmation dialog (never full PaneSheet).
    const closeRowBtn = desktopPage
      .locator("button[aria-label^='Close '], [role='button'][aria-label^='Close ']")
      .filter({ hasNotText: /menu/i })
      .last();
    await closeRowBtn.waitFor({ state: "visible", timeout: 10_000 });
    await closeRowBtn.click();

    await waitFor(
      "standalone Close confirmation dialog",
      async () => {
        const count = await desktopPage.locator("[role='dialog']").count();
        return count > 0 ? count : undefined;
      },
      10_000,
    );
    const closeDialogTexts = await desktopPage.locator("[role='dialog']").allInnerTexts();
    expect(closeDialogTexts).toHaveLength(1);
    expect(closeDialogTexts[0]).toMatch(/Close .+\?/);
    expect(closeDialogTexts[0]).toContain("This terminates the terminal process");
    expect(closeDialogTexts[0]).not.toContain("Open in terminal");
    expect(closeDialogTexts[0]).not.toContain("ATTACH FROM ANY TERMINAL");
    await desktopPage.keyboard.press("Escape");
    await desktopPage.locator("[role='dialog']").first().waitFor({ state: "detached", timeout: 10_000 });

    // 3. Open desktop PaneSheet (`More for ...`) and capture screenshot after fade-in settles.
    const moreBtn = desktopPage.locator("button[aria-label^='More for '], [role='button'][aria-label^='More for ']").first();
    await moreBtn.waitFor({ state: "visible", timeout: 10_000 });
    await moreBtn.click();
    const paneDialog = desktopPage.locator("[role='dialog']").first();
    await paneDialog.waitFor({ state: "visible", timeout: 10_000 });
    await desktopPage.waitForTimeout(300);
    await desktopPage.screenshot({ path: shot("05-pane-sheet-1280.png") });
    await desktopPage.keyboard.press("Escape");
    await paneDialog.waitFor({ state: "detached", timeout: 10_000 });
  }, 60_000);

  it("shows Mux sidebar and workspace row attention badges matching overview counts and opens Mux via keyboard shortcut (Issue #194)", async () => {
    const modKey = process.platform === "darwin" ? "Meta" : "Control";

    // Leave Mux overview for a workspace chat tab first so both badges and the global open-Mux shortcut are tested from outside Mux.
    const wsRow = desktopPage.getByTestId("sidebar-project-workspace-list-scroll").getByText("work", { exact: true }).last();
    await wsRow.waitFor({ state: "visible", timeout: 15_000 });
    await wsRow.click();
    const agyTab = desktopPage.getByTestId(`workspace-tab-agent_${agyAgentId}`);
    await agyTab.waitFor({ state: "visible", timeout: 15_000 });
    await agyTab.click();
    await desktopPage.getByLabel("Search panes").waitFor({ state: "detached", timeout: 10_000 });

    // Sidebar Mux entry trailing badge and `work` workspace row badge both report the 1 blocked Claude pane.
    const sidebarBlockedBadge = desktopPage.getByTestId("mux-sidebar-badge-blocked");
    await sidebarBlockedBadge.waitFor({ state: "visible", timeout: 15_000 });
    expect(((await sidebarBlockedBadge.textContent()) ?? "").trim()).toBe("1");

    const workspaceBlockedBadge = desktopPage
      .getByTestId("sidebar-project-workspace-list-scroll")
      .locator("[aria-label='1 Mux agent blocked']")
      .first();
    await workspaceBlockedBadge.waitFor({ state: "visible", timeout: 15_000 });
    expect(((await workspaceBlockedBadge.textContent()) ?? "").trim()).toBe("1");

    // Global shortcut `Mod+Shift+M` opens the Mux overview directly from the chat view.
    await desktopPage.keyboard.press(`${modKey}+Shift+M`);
    await desktopPage.getByLabel("Search panes").waitFor({ state: "visible", timeout: 15_000 });
    await desktopPage.getByText("e2e-ws", { exact: false }).first().waitFor({ state: "visible", timeout: 15_000 });

    // Confirm the overview's `Needs you` count matches the sidebar and workspace badge counts.
    const needsYouCount = await desktopPage.evaluate<number>(
      `(() => {
        const tabs = [...document.querySelectorAll("[role='tablist'][aria-label='Status'] [role='tab']")];
        const tab = tabs.find((el) => (el.innerText || "").includes("Needs you"));
        const match = tab ? /(\\d+)/.exec(tab.innerText || "") : null;
        return match ? Number(match[1]) : NaN;
      })()`,
    );
    expect(needsYouCount).toBe(1);

    // Shortcut `Mod+Shift+J` jumps straight to the blocked Claude trust-prompt chat.
    await desktopPage.keyboard.press(`${modKey}+Shift+J`);
    await waitFor(
      "Mod+Shift+J to open the blocked Claude agent tab",
      async () => {
        const selected = await desktopPage
          .getByTestId(`workspace-tab-agent_${trustAgentId}`)
          .getAttribute("aria-selected")
          .catch(() => null);
        return selected === "true" ? true : undefined;
      },
      15_000,
    );
  }, 60_000);

  it("enforces 390×844 mobile viewport sheet button geometry, zero text overflow/drift, and no duplicate warning banners (PR #177, PR #182)", async () => {
    // Dedicated fresh 390×844 BrowserContext so compact layout mounts cleanly from initial render.
    const mobileContext = await browser!.newContext({ viewport: { width: 390, height: 844 } });
    try {
      const mobilePage = await preparePage(mobileContext, origin, pageErrors);
      await approvePluginIfPrompted(mobilePage);

      // Open the mobile sidebar drawer and verify both Mux attention badges render cleanly before entering Mux overview (#194).
      const menuBtn = mobilePage.getByTestId("menu-button");
      await menuBtn.waitFor({ state: "visible", timeout: 15_000 });
      await menuBtn.click();
      const mobileSidebarBadge = mobilePage.getByTestId("mux-sidebar-badge-blocked");
      await mobileSidebarBadge.waitFor({ state: "visible", timeout: 15_000 });
      expect(((await mobileSidebarBadge.textContent()) ?? "").trim()).toBe("1");
      const mobileWorkspaceBadge = mobilePage.locator("[aria-label='1 Mux agent blocked']").first();
      await mobileWorkspaceBadge.waitFor({ state: "visible", timeout: 15_000 });
      expect(((await mobileWorkspaceBadge.textContent()) ?? "").trim()).toBe("1");

      await openMuxOverview(mobilePage, "e2e-ws");
      await mobilePage.screenshot({ path: shot("06-overview-390.png") });

      const overviewScrollWidth = await mobilePage.evaluate<number>("document.documentElement.scrollWidth");
      expect(overviewScrollWidth).toBeLessThanOrEqual(390);

      // Open PaneSheet for the local Pi pane (no companion installed in sandbox HOME -> exercises both PR #177 & PR #182).
      // Compact rows hide redundant `paneHarness` text on line 1 (HarnessBadge conveys the icon), so match the Pi row
      // via its accessible `agentSpeech` label and click the "More for ..." button on the same horizontal band.
      const piRow = mobilePage
        .locator(
          "button[aria-label*=', Pi,'], [role='button'][aria-label*=', Pi,'], button[aria-label^='Pi,'], [role='button'][aria-label^='Pi,']",
        )
        .first();
      await piRow.waitFor({ state: "visible", timeout: 15_000 });
      const piBox = await piRow.boundingBox();
      expect(piBox).not.toBeNull();
      const piCenterY = piBox!.y + piBox!.height / 2;
      const moreButtons = mobilePage.locator("button[aria-label^='More for '], [role='button'][aria-label^='More for ']");
      const moreCount = await moreButtons.count();
      let clickedPiMore = false;
      for (let i = 0; i < moreCount; i++) {
        const candidate = moreButtons.nth(i);
        const box = await candidate.boundingBox();
        if (box && Math.abs((box.y + box.height / 2) - piCenterY) < 36) {
          await candidate.click();
          clickedPiMore = true;
          break;
        }
      }
      expect(clickedPiMore).toBe(true);

      await mobilePage.getByText("Open in terminal", { exact: true }).waitFor({ state: "visible", timeout: 10_000 });
      await mobilePage.waitForTimeout(300);
      await mobilePage.screenshot({ path: shot("07-pane-sheet-390.png") });

      const sheetGeom = await mobilePage.evaluate<MobileSheetGeometry>(`(() => {
        const anchor = [...document.querySelectorAll("div, span")].find(
          (el) => el.childElementCount === 0 && (el.innerText || "").trim() === "Open in terminal",
        );
        let sheetRoot = document.body;
        if (anchor) {
          let cur = anchor.parentElement;
          while (cur && cur !== document.body) {
            const r = cur.getBoundingClientRect();
            if (r.width >= 350 && r.height >= 350 && r.top > 20) {
              sheetRoot = cur;
            }
            cur = cur.parentElement;
          }
        }
        const labels = ["Open chat", "Attach a chat", "Open in terminal", "Close pane"];
        const buttons = [];
        for (const label of labels) {
          const textEl = [...sheetRoot.querySelectorAll("div, span")].find(
            (el) => el.childElementCount === 0 && (el.innerText || "").trim() === label,
          );
          if (!textEl) continue;
          const btn = textEl.closest("button, [role='button'], [tabindex='0']") || textEl.parentElement;
          const br = btn.getBoundingClientRect();
          const tr = textEl.getBoundingClientRect();
          buttons.push({
            label,
            buttonWidth: Math.round(br.width),
            buttonLeft: Math.round(br.left),
            buttonRight: Math.round(br.right),
            textLeft: Math.round(tr.left),
            textRight: Math.round(tr.right),
            textScrollWidth: Math.round(textEl.scrollWidth),
            textClientWidth: Math.round(textEl.clientWidth),
          });
        }
        // Match exact banner/notice titles inside the sheet (not body copy): catches pre-PR-#182 duplicate
        // warning banners where BOTH a companion warning banner AND "Fallback input"/"Read-only" appeared together.
        const noticeHeadings = [...sheetRoot.querySelectorAll("div, span")]
          .filter((el) => el.childElementCount === 0)
          .map((el) => (el.innerText || "").trim())
          .filter((text) =>
            /^(Fallback input|Read-only|Pi input companion|Pi companion.*|Install Pi input companion|Update Pi input companion|Replace Pi input companion)$/i.test(text),
          );
        return {
          viewportWidth: window.innerWidth,
          docScrollWidth: document.documentElement.scrollWidth,
          buttons,
          noticeHeadings,
        };
      })()`);

      expect(sheetGeom.viewportWidth).toBe(390);
      expect(sheetGeom.docScrollWidth).toBeLessThanOrEqual(390);
      expect(sheetGeom.buttons.length).toBeGreaterThanOrEqual(3);

      for (const btn of sheetGeom.buttons) {
        // PR #177: compact sheet action buttons must span container width (390px minus horizontal sheet padding <= 64px).
        expect(btn.buttonWidth, `${btn.label} width`).toBeGreaterThanOrEqual(390 - 64);
        expect(btn.buttonLeft, `${btn.label} left`).toBeGreaterThanOrEqual(0);
        expect(btn.buttonRight, `${btn.label} right`).toBeLessThanOrEqual(390 + 1);
        // No text overflow or right drift: label sits cleanly centered inside the button bounds.
        expect(btn.textScrollWidth, `${btn.label} scrollWidth`).toBeLessThanOrEqual(btn.textClientWidth + 1);
        expect(btn.textLeft, `${btn.label} textLeft`).toBeGreaterThanOrEqual(btn.buttonLeft);
        expect(btn.textRight, `${btn.label} textRight`).toBeLessThanOrEqual(btn.buttonRight + 1);
        const btnCenter = (btn.buttonLeft + btn.buttonRight) / 2;
        const textCenter = (btn.textLeft + btn.textRight) / 2;
        expect(Math.abs(textCenter - btnCenter), `${btn.label} horizontal centering`).toBeLessThanOrEqual(12);
      }

      // PR #182: on a local Pi pane without companion, PaneSheet renders at most ONE notice/warning banner (no duplicate).
      expect(sheetGeom.noticeHeadings.length).toBeLessThanOrEqual(1);

      // Dismiss mobile bottom sheet via its close button (top-right `×`) or backdrop and also verify `+ New` sheet at 390×844.
      const closeSheetBtn = mobilePage.locator("button[aria-label='Close'], [role='button'][aria-label='Close']").last();
      if (await closeSheetBtn.isVisible().catch(() => false)) {
        await closeSheetBtn.click();
      } else {
        await mobilePage.locator("[aria-label='Dismiss']").last().click({ position: { x: 10, y: 10 }, force: true });
      }
      await mobilePage.getByText("Open in terminal", { exact: true }).waitFor({ state: "detached", timeout: 10_000 });

      await mobilePage.waitForTimeout(300);
      await mobilePage.locator("button, [role='button']").filter({ hasText: /^\+\s*New$/ }).first().click();
      await mobilePage.getByText(/New folder/i).first().waitFor({ state: "visible", timeout: 10_000 });
      await mobilePage.waitForTimeout(300);
      await mobilePage.screenshot({ path: shot("08-new-sheet-390.png") });
      const newSheetScrollWidth = await mobilePage.evaluate<number>("document.documentElement.scrollWidth");
      expect(newSheetScrollWidth).toBeLessThanOrEqual(390);
    } finally {
      await mobileContext.close().catch(() => {});
    }
  }, 90_000);

  it("logged zero uncaught page errors or plugin runtime/schema failures", async () => {
    expect(pageErrors).toEqual([]);
    const logs = await client.getPluginLogs(PLUGIN_ID);
    expect(logs.some((entry) => entry.message.includes("Plugin ready"))).toBe(true);
    const bad = logs.filter(
      (entry) =>
        entry.stream === "stderr" ||
        /uncaught|unhandled|ZodError|TypeError|ReferenceError|SyntaxError|Plugin failed/i.test(entry.message),
    );
    expect(bad).toEqual([]);
    // Sanity-check every pane ID we set up was referenced.
    expect([agyPaneId, piPaneId, claudeTrustPaneId, shellPaneId].every((id) => id.startsWith("tmux:%"))).toBe(true);
  }, 30_000);
});
