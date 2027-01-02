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
import { appendFile, chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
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
import { agentLabel } from "../client/helpers.js";
import { paseoKeepsReportedModel } from "./support/paseo-version.js";
import { MUX_BIND_OPTION } from "../shared/model.js";
import { muxPendingSteersRpc } from "../shared/pending-steers.js";
import { muxOverviewRpc, muxPaneCreateRpc, muxWorkspaceCreateRpc } from "../shared/rpc.js";
import { UPSTREAM_BASELINES } from "../server/compat.js";
import { resolveHookSocketPath } from "../server/hook-socket-path.mjs";
import {
  assertDaemonLogClean,
  assertPluginLogsClean,
  auditDaemonLogFiles,
  type BrowserLogCollector,
  createBrowserLogCollector,
  type DaemonLogGateOptions,
  formatLogViolations,
} from "./support/e2e-log-gate.js";
import {
  writeIsolatedDaemonConfig,
  writeRexUnreachableStub,
  writeUnavailableAgentCliStubs,
} from "./support/e2e-sandbox.js";
import { chatComposer, composerPainted, composerText } from "./e2e-frontend/composer.js";
import { TUI_REPLAY_PTY_SCRIPT } from "./support/tui-replay.js";
import { reachLastOption, sheetFooter } from "./e2e-frontend/new-sheet.js";

const execFileAsync = promisify(execFile);

type DaemonClient = ReturnType<typeof createHostClient>;

const PLUGIN_ID = "paseo-mux";
const SETTINGS_ID = "mux-connection";
const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_CLAUDE_SRC = join(PLUGIN_DIR, "test", "support", "fake-claude.cjs");
const TRUST_FIXTURE_PATH = join(PLUGIN_DIR, "test", "fixtures", "tui", "claude", "trust-prompt-allow.00-initial.screen.txt");
const CLAUDE_CONFIG_PANEL_FIXTURE_PATH = join(
  PLUGIN_DIR,
  "test",
  "fixtures",
  "tui",
  "claude",
  "slash-config-collapsed-80x24.screen.txt",
);
const CLAUDE_IDLE_FIXTURE_PATH = join(PLUGIN_DIR, "test", "fixtures", "tui", "claude", "idle.screen.txt");
const SCREENSHOT_DIR = resolve(
  process.env.PASEO_MUX_E2E_SCREENSHOT_DIR?.trim() || join(PLUGIN_DIR, "test-results", "e2e-frontend-screenshots"),
);
const FRONTEND_DAEMON_LOG_GATE_OPTIONS: DaemonLogGateOptions = {
  allowlist: [
    {
      id: "intentional_nonexistent_folder_toast_test",
      pattern: /Error handling message.*does-not-exist-e2e is not an existing folder/,
      reason:
        "Intentional negative test submits a non-existent folder in NewSheet to verify user-visible error toasts strip requestType=/code=handler_error.",
    },
    {
      id: "intentional_runtime_permission_mode_refusal_ui",
      pattern:
        /session: set_agent_mode_request error.*This session's Shift\+Tab cycle may include Bypass/,
      reason:
        "Intentional UI test exercises runtime permission mode change refusal on a running mux-claude session.",
    },
  ],
};
const FRONTEND_POST_RESTART_DAEMON_LOG_GATE_OPTIONS: DaemonLogGateOptions = {
  allowlist: [
    ...(FRONTEND_DAEMON_LOG_GATE_OPTIONS.allowlist ?? []),
    {
      id: "intentional_daemon_sigterm_agent_manager_shutting_down",
      pattern: /AgentManagerShuttingDownError.*Agent manager is shutting down/,
      reason:
        "The final reconnect E2E test intentionally SIGTERMs the running Paseo daemon mid-session to test Reconnecting… and recovery; an in-flight agent refresh can race with AgentManager shutdown.",
    },
    {
      id: "intentional_daemon_sigterm_metadata_mirror_closed",
      pattern: /\[paseo-mux\] failed to mirror agent metadata for .*: Daemon client closed/,
      reason:
        "The final reconnect E2E test intentionally SIGTERMs the running Paseo daemon; an in-flight metadata mirror write can fail with 'Daemon client closed' as the daemon exits.",
    },
  ],
};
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
const LEAKY_ENV_PREFIXES = ["PASEO_", "HC_", "HERDR_", "REX_", "TMUX", "CLAUDE_CODE_", "ANTIGRAVITY_", "FAKE_CLAUDE_"];
const LEAKY_ENV_NAMES = [
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "PI_CODING_AGENT_DIR",
  "AGY_DATA_DIR",
  "ANTHROPIC_MODEL",
];

function buildSandboxEnv(
  root: string,
  paseoHome: string,
  port: number,
  binDir: string,
  eventLogPath: string,
  gateDir: string,
): NodeJS.ProcessEnv {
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
    FAKE_CLAUDE_EVENT_LOG: eventLogPath,
    FAKE_CLAUDE_GATE_DIR: gateDir,
    FAKE_CLAUDE_TURN_MS: "250",
    FAKE_CLAUDE_STEER_DRAIN_MS: "400",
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

interface FakeClaudeEvent {
  ts: string;
  pid: number;
  sessionId: string;
  event: string;
  transcriptPath?: string;
  text?: string;
  command?: string;
  reason?: string;
  signal?: string;
  oldSessionId?: string | null;
  newSessionId?: string;
}

async function readFakeClaudeEvents(eventLogPath: string): Promise<FakeClaudeEvent[]> {
  if (!existsSync(eventLogPath)) return [];
  const raw = await readFile(eventLogPath, "utf8").catch(() => "");
  const out: FakeClaudeEvent[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as FakeClaudeEvent);
    } catch {
      // Ignore partial line during concurrent append.
    }
  }
  return out;
}

function extractAgentStatus(snapshot: unknown): string | undefined {
  const rec = snapshot as { agent?: { status?: string }; status?: string } | null;
  return rec?.agent?.status ?? rec?.status;
}

function extractTimelineTexts(payload: unknown): Array<{ type: string; text: string }> {
  const entries = (payload as { entries?: Array<{ item?: { type?: string; text?: string } }> })?.entries ?? [];
  const items: Array<{ type: string; text: string }> = [];
  for (const entry of entries) {
    const item = entry?.item;
    if (item && typeof item.type === "string" && typeof item.text === "string") {
      items.push({ type: item.type, text: item.text });
    }
  }
  return items;
}

async function readPageText(page: Page): Promise<string> {
  return await page.evaluate<string>("document.body ? document.body.innerText : ''");
}

async function readObservedAlerts(page: Page): Promise<string[]> {
  return await page.evaluate<string[]>("Array.isArray(window.__pmxObservedAlerts) ? [...window.__pmxObservedAlerts] : []");
}

const OBSERVE_ALERTS_INIT_SCRIPT = `(() => {
  const recorded = [];
  window.__pmxObservedAlerts = recorded;
  const recordNode = (el) => {
    if (!el || typeof el.innerText !== "string") return;
    const text = el.innerText.replace(/\\s+/g, " ").trim();
    if (!text) return;
    if (recorded[recorded.length - 1] !== text) recorded.push(text);
  };
  const scan = () => {
    for (const el of document.querySelectorAll("[data-testid='app-toast'], [role='alert']")) {
      recordNode(el);
    }
  };
  const attach = () => {
    if (!document.documentElement) return;
    scan();
    const obs = new MutationObserver(() => scan());
    obs.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", attach, { once: true });
  } else {
    attach();
  }
})();`;

async function preparePage(
  context: BrowserContext,
  origin: string,
  browserLogs: BrowserLogCollector,
  label: string,
): Promise<Page> {
  const page = await context.newPage();
  browserLogs.attachPage(page, label);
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
  await page.addInitScript(OBSERVE_ALERTS_INIT_SCRIPT);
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
  await page.locator("input[aria-label='Search panes']:visible").first().waitFor({ state: "visible", timeout: 20_000 });
  await waitFor(
    `Mux overview showing ${expectedWorkspaceLabel}`,
    async () => ((await readPageText(page)).includes(expectedWorkspaceLabel) ? true : undefined),
    20_000,
  );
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
  let mergedDir: string;
  let binDir: string;
  let claudeBin: string;
  let eventLogPath: string;
  let gateDir: string;
  let daemonLog: string;
  let env: NodeJS.ProcessEnv;
  let port: number;
  let origin: string;
  let daemon: ChildProcess | undefined;
  let client: DaemonClient;
  let browser: Browser | undefined;
  let desktopContext: BrowserContext | undefined;
  let desktopPage: Page;
  const browserLogs = createBrowserLogCollector();
  const trackedHcPids = new Set<number>();

  let tmuxWorkspaceId: string;
  let paseoWorkspaceId: string | undefined;
  let agyPaneId: string;
  let piPaneId: string;
  let claudeTrustPaneId: string;
  let shellPaneId: string;
  let fakeClaudePaneId = "";
  let agyAgentId: string;
  let trustAgentId: string;
  let fakeClaudeAgentId = "";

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
    mergedDir = join(root, "merged");
    binDir = join(root, "bin");
    eventLogPath = join(root, "events.jsonl");
    gateDir = join(root, "gates");
    daemonLog = join(root, "daemon.out");

    for (const dir of [
      paseoHome,
      workDir,
      mergedDir,
      binDir,
      gateDir,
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

    // Seed `~/.claude/settings.json` with a configured model so `mux-claude` exposes a concrete catalog
    // (no `native-default` entry), matching real configured Claude / Codex / Pi / Agy catalogs (#438).
    await writeFile(
      join(root, "h", ".claude", "settings.json"),
      JSON.stringify({ model: "claude-sonnet-4-5", effortLevel: "high" }),
      "utf8",
    );

    // A user skill, so the composer's `/` menu has a Claude entry to pick (composer text case).
    await mkdir(join(root, "h", ".claude", "skills", "e2e-notes"), { recursive: true });
    await writeFile(
      join(root, "h", ".claude", "skills", "e2e-notes", "SKILL.md"),
      "---\nname: e2e-notes\ndescription: E2E notes skill\n---\nTake notes.\n",
      "utf8",
    );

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

    // Deterministic zero-LLM `claude` stub (`fake-claude.cjs`) for desktop steer & in-place restart loops (#192).
    const nodeLink = join(binDir, "node");
    await symlink(process.execPath, nodeLink);
    const fakeClaudeSource = await readFile(FAKE_CLAUDE_SRC, "utf8");
    claudeBin = join(binDir, "claude");
    await writeFile(claudeBin, `#!${nodeLink}\n${fakeClaudeSource}`, "utf8");
    await chmod(claudeBin, 0o755);

    // Isolate `rex` (prevent macOS `/Applications/Rex.app/Contents/MacOS/rex` fallback) and unstubbed host agent CLIs.
    await writeRexUnreachableStub(binDir);
    await writeUnavailableAgentCliStubs(binDir, { exclude: ["agy", "claude"] });

    port = await allocateFreePort();
    origin = `http://127.0.0.1:${port}`;
    env = buildSandboxEnv(root, paseoHome, port, binDir, eventLogPath, gateDir);

    await writeIsolatedDaemonConfig(paseoHome, {
      features: { webUi: { enabled: true } },
      daemon: { listen: `127.0.0.1:${port}` },
    });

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
        effort: "high",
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
      `bash -c 'printf "{\\"pid\\":%s,\\"sessionId\\":\\"${claudeSessionId}\\"}\\n" "$$" > "${claudeSessionsDir}/$$.json"; printf "\\033[2J\\033[H"; cat "${trustScreenCopy}"; exec -a claude /bin/sleep 600'`,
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
    paseoWorkspaceId = agyAgent.workspaceId;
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
    desktopPage = await preparePage(desktopContext, origin, browserLogs, "desktop-1280");
  }, 180_000);

  afterAll(async () => {
    const problems: string[] = [];
    const fakePids = eventLogPath
      ? new Set((await readFakeClaudeEvents(eventLogPath)).map((e) => e.pid).filter((p) => p > 0))
      : new Set<number>();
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

    if (fakePids.size > 0) {
      const fakeDeadline = Date.now() + 3_000;
      while ([...fakePids].some(pidAlive) && Date.now() < fakeDeadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      const fakeSurvivors = [...fakePids].filter(pidAlive);
      for (const pid of fakeSurvivors) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
      if (fakeSurvivors.length > 0) {
        problems.push(`fake-claude processes survived teardown: ${fakeSurvivors.join(", ")}`);
      }
    }

    if (paseoHome) {
      const logViolations = await auditDaemonLogFiles(
        { paseoHome, daemonOutPath: daemonLog },
        FRONTEND_POST_RESTART_DAEMON_LOG_GATE_OPTIONS,
      );
      if (logViolations.length > 0) {
        problems.push(formatLogViolations(logViolations));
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

    // Verify Permission Mode selector in `+ New` / New Workspace draft composer for Claude Code (Mux) and Codex (Mux) (#455).
    const modelTrigger = desktopPage.locator("[data-testid='combined-model-selector']:visible").first();
    const modeTrigger = desktopPage.locator("[data-testid='mode-control']:visible").first();
    await modelTrigger.click();
    await desktopPage.getByText("Claude Code (Mux)", { exact: false }).first().click();
    await desktopPage.getByText("Claude Sonnet", { exact: false }).first().click();
    await waitFor(
      "Claude Code (Mux) default mode label (Always ask) visible in New Workspace composer",
      async () => {
        if ((await modeTrigger.count()) === 0) return undefined;
        // biome-ignore lint/performance/useDomNodeTextContent: Playwright Locator.innerText() reads visible rendered text.
        const text = (await modeTrigger.innerText()).trim();
        return /Always ask/i.test(text) ? text : undefined;
      },
      15_000,
    );
    await modeTrigger.click();
    await waitFor(
      "Claude Code (Mux) permission mode dropdown lists all 5 modes",
      async () => {
        const text = await readPageText(desktopPage);
        return /Plan mode/i.test(text) &&
          /Always ask/i.test(text) &&
          /Accept file edits/i.test(text) &&
          /Auto mode/i.test(text) &&
          /\bBypass\b/i.test(text)
          ? true
          : undefined;
      },
      10_000,
    );
    await desktopPage.waitForTimeout(250);
    await desktopPage.screenshot({ path: shot("01a-permission-mode-selector-claude-1280.png") });
    await desktopPage.keyboard.press("Escape");

    await modelTrigger.click();
    await desktopPage.getByText("Codex (Mux)", { exact: false }).first().click();
    await desktopPage.getByText("GPT-5.4 Codex", { exact: false }).first().click();
    await waitFor(
      "Codex (Mux) default mode label (Default permissions) visible in New Workspace composer",
      async () => {
        if ((await modeTrigger.count()) === 0) return undefined;
        // biome-ignore lint/performance/useDomNodeTextContent: Playwright Locator.innerText() reads visible rendered text.
        const text = (await modeTrigger.innerText()).trim();
        return /Default permissions/i.test(text) ? text : undefined;
      },
      15_000,
    );
    await modeTrigger.click();
    await waitFor(
      "Codex (Mux) permission mode dropdown lists all 4 modes",
      async () => {
        const text = await readPageText(desktopPage);
        return /Read-only/i.test(text) &&
          /Default permissions/i.test(text) &&
          /Auto-review/i.test(text) &&
          /Full access/i.test(text)
          ? true
          : undefined;
      },
      10_000,
    );
    await desktopPage.waitForTimeout(250);
    await desktopPage.screenshot({ path: shot("01b-permission-mode-selector-codex-1280.png") });
    await desktopPage.keyboard.press("Escape");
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

    const composer = chatComposer(desktopPage);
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
        const hasPreface = text.includes("This choice is saved for this folder and is not a one-time approval.");
        const hasChannel = text.includes("Via screen · sends a guarded terminal keystroke.");
        return hasPrompt && hasPreface && hasChannel ? true : undefined;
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
    await desktopPage.getByRole("button", { name: "Trust folder", exact: true }).last().waitFor({ state: "visible", timeout: 10_000 });
    await desktopPage.getByRole("button", { name: "Deny", exact: true }).last().waitFor({ state: "visible", timeout: 10_000 });
    await desktopPage.screenshot({ path: shot("02-tui-approval-card-1280.png") });

    // Verify declarative `mux-home` and `mux-terminal` pills on the Mux Claude chat (`mux-model` pill is removed;
    // the active runtime model is surfaced directly in Paseo's native bottom-left model selector).
    const homePill = desktopPage.locator("[data-testid='plugin-composer-pill-paseo-mux-mux-home']:visible");
    const terminalPill = desktopPage.locator("[data-testid='plugin-composer-pill-paseo-mux-mux-terminal']:visible");
    await homePill.waitFor({ state: "visible", timeout: 15_000 });
    await terminalPill.waitFor({ state: "visible", timeout: 15_000 });
    expect(await desktopPage.getByTestId("plugin-composer-pill-paseo-mux-mux-model").count()).toBe(0);
    // biome-ignore lint/performance/useDomNodeTextContent: Playwright Locator.innerText() reads visible rendered text.
    expect((await terminalPill.innerText()).trim()).toBe("Terminal");
    const homeBox = await homePill.boundingBox();
    const terminalBox = await terminalPill.boundingBox();
    expect(homeBox).not.toBeNull();
    expect(terminalBox).not.toBeNull();
    expect(terminalBox!.x).toBeGreaterThan(homeBox!.x);

    // The composer reads model, thinking, mode, backend from left to right, on one row.
    const backendLabel = desktopPage.locator("[data-testid='mux-backend-label']:visible").first();
    await backendLabel.waitFor({ state: "visible", timeout: 15_000 });
    // biome-ignore lint/performance/useDomNodeTextContent: Playwright Locator.innerText() reads visible rendered text.
    expect((await backendLabel.innerText()).trim()).toBe("tmux");
    const thinkingSelector = desktopPage.locator("[data-testid='agent-thinking-selector']:visible").first();
    await waitFor(
      "the thinking selector to show High",
      async () => {
        if ((await thinkingSelector.count()) === 0) return undefined;
        // biome-ignore lint/performance/useDomNodeTextContent: Playwright Locator.innerText() reads visible rendered text.
        return (await thinkingSelector.innerText()).trim() === "High" ? true : undefined;
      },
      15_000,
    );
    await waitFor(
      "model, thinking, mode and backend in that order on one row",
      async () => {
        const boxes = await Promise.all(
          ["combined-model-selector", "agent-thinking-selector", "mode-control", "mux-backend-label"].map((testId) =>
            desktopPage.locator(`[data-testid='${testId}']:visible`).first().boundingBox({ timeout: 1_000 }),
          ),
        );
        const centre = (box: (typeof boxes)[number]) => box!.y + box!.height / 2;
        return boxes.every(Boolean) &&
          boxes.slice(1).every((box, i) => box!.x >= boxes[i]!.x + boxes[i]!.width && Math.abs(centre(box) - centre(boxes[0]!)) < 6)
          ? true
          : undefined;
      },
      10_000,
    );
    await desktopPage.screenshot({ path: shot("02b-backend-label-1280.png") });

    // A narrow desktop pane moves the label into the model sheet while the layout stays non-compact: a row there too.
    await desktopPage.setViewportSize({ width: 780, height: 800 });
    await backendLabel.waitFor({ state: "hidden", timeout: 10_000 });
    await desktopPage.locator("[data-testid='combined-model-selector']:visible").first().click();
    const sheetLabel = desktopPage.getByTestId("agent-controls-settings-list").getByTestId("mux-backend-label");
    await sheetLabel.waitFor({ state: "visible", timeout: 10_000 });
    await waitFor(
      "the backend label to lay out as a sheet row",
      // biome-ignore lint/performance/useDomNodeTextContent: Playwright Locator.innerText() reads visible rendered text.
      async () => ((await sheetLabel.innerText()).split("\n").map((line) => line.trim()).join(" ") === "Backend tmux" ? true : undefined),
      10_000,
    );
    await desktopPage.waitForTimeout(350);
    await desktopPage.screenshot({ path: shot("02c-backend-row-narrow-desktop-780.png") });
    await desktopPage.keyboard.press("Escape");
    await sheetLabel.waitFor({ state: "detached", timeout: 10_000 });
    await desktopPage.setViewportSize({ width: 1280, height: 800 });

    await waitFor(
      "native Paseo composer model selector to display runtime model claude-opus-4-6",
      async () => {
        const selector = desktopPage.locator("[data-testid='combined-model-selector']:visible").first();
        if ((await selector.count()) === 0) return undefined;
        // biome-ignore lint/performance/useDomNodeTextContent: Playwright Locator.innerText() reads visible rendered text.
        const text = (await selector.innerText()).trim();
        return text.includes("claude-opus-4-6") ? text : undefined;
      },
      15_000,
    );
  }, 60_000);

  it("switches to active `paseo/terminal` tab and displays `.xterm` when clicking Terminal on a workspace with an existing chat tab (PR #175)", async () => {
    // Clicking the declarative `mux-home` composer pill opens Mux overview directly (#194).
    const homePill = desktopPage.locator("[data-testid='plugin-composer-pill-paseo-mux-mux-home']:visible");
    await homePill.waitFor({ state: "visible", timeout: 10_000 });
    await homePill.click();
    await desktopPage.getByText("e2e-ws", { exact: false }).first().waitFor({ state: "visible", timeout: 20_000 });
    await desktopPage.waitForTimeout(300);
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

    const openTermBtn = desktopPage.locator("button, [role='button']").filter({ hasText: /^Terminal$/ }).last();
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

  it("keeps Backend selector visible & switchable in `+ New` for an existing workspace (PR #166) and houses Close pane inside `More` PaneSheet", async () => {
    await openMuxOverview(desktopPage, "e2e-ws");

    // 1. `+ New` selecting an existing workspace (`e2e-ws`) keeps `BACKEND` (`Auto` / `herdr-core` / `tmux`) visible & switchable.
    await desktopPage.locator("button, [role='button']").filter({ hasText: /^\+\s*New$/ }).first().click();
    const dialog = desktopPage.locator("[role='dialog']").first();
    await dialog.waitFor({ state: "visible", timeout: 10_000 });

    await dialog.locator("button, [role='button'], [role='radio']").filter({ hasText: "e2e-ws" }).first().click();
    // The button is pinned: inside the viewport as the sheet stands, before anything scrolls it.
    const footer = await sheetFooter(desktopPage);
    expect(footer).not.toBeNull();
    expect(footer!.summary).toBe("New tab in e2e-ws · tmux");
    expect(footer!.top).toBeGreaterThanOrEqual(0);
    expect(footer!.bottom).toBeLessThanOrEqual(800);
    expect(footer!.hittable).toBe(true);
    await dialog.locator("[aria-label^='Backend, ']").first().click();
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
    expect((await sheetFooter(desktopPage))!.summary).toBe(`New herdr-core pane in ${workDir}`);
    expect(await reachLastOption(desktopPage)).toBe(true);
    expect((await sheetFooter(desktopPage))!.bottom).toBeLessThanOrEqual(800);
    await desktopPage.waitForTimeout(300);
    await desktopPage.screenshot({ path: shot("04-new-sheet-1280.png") });
    await desktopPage.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached", timeout: 10_000 });

    // 2. Open desktop PaneSheet (`More for ...`), verify Close pane opens an inline confirmation, and capture screenshots after fade-in settles.
    const moreBtn = desktopPage.locator("button[aria-label^='More for '], [role='button'][aria-label^='More for ']").first();
    await moreBtn.waitFor({ state: "visible", timeout: 10_000 });
    await moreBtn.click();
    const paneDialog = desktopPage.locator("[role='dialog']").first();
    await paneDialog.waitFor({ state: "visible", timeout: 10_000 });
    await desktopPage.waitForTimeout(300);
    await desktopPage.screenshot({ path: shot("05-pane-sheet-1280.png") });
    await paneDialog.locator("button, [role='button']").filter({ hasText: /^Close pane$/ }).first().click();
    await waitFor(
      "inline Close confirmation inside PaneSheet",
      async () => {
        // biome-ignore lint/performance/useDomNodeTextContent: Playwright Locator.innerText() reads visible rendered text.
        const text = await paneDialog.innerText();
        return /^Close .+\?$/m.test(text) && /\bCancel\b/.test(text) ? true : undefined;
      },
      10_000,
    );
    await desktopPage.screenshot({ path: shot("05-pane-sheet-close-confirm-1280.png") });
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
      const mobilePage = await preparePage(mobileContext, origin, browserLogs, "mobile-390");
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
      // Compact defaults to status grouping with Idle collapsed by default, so expand Idle first to reveal the Pi row.
      const idleToggle = mobilePage
        .locator("button[aria-label^='Idle,'], [role='button'][aria-label^='Idle,']")
        .first();
      await idleToggle.waitFor({ state: "visible", timeout: 10_000 });
      expect(await idleToggle.getAttribute("aria-expanded")).toBe("false");
      await idleToggle.click();
      await waitFor(
        "mobile-390 Idle section expanded",
        async () => ((await idleToggle.getAttribute("aria-expanded")) === "true" ? true : undefined),
        10_000,
      );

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

  it("sends a steer via Send and steer on a working pane and renders Queued (1) pill + PendingSteersPopover (Issue #192)", async () => {
    const createdPane = await call(muxPaneCreateRpc, { workspaceId: tmuxWorkspaceId });
    fakeClaudePaneId = createdPane.terminalId;
    const rawPane = fakeClaudePaneId.slice("tmux:".length);
    await tmux(["select-pane", "-t", rawPane, "-T", "E2E Steer Claude"]);
    // Prepend sandbox `binDir` inside this pane's shell so macOS `/etc/profile` (`path_helper`)
    // cannot reorder host `/opt/homebrew/bin/claude` ahead of our deterministic `fake-claude.cjs`
    // when `mux.agent.restart` later invokes bare `claude --resume <id>` in this pane.
    await tmux(["send-keys", "-t", rawPane, `export PATH="${binDir}:$PATH"; cd "${workDir}" && "${claudeBin}"`, "Enter"]);

    await waitFor(
      "fake-claude pane detected as idle claude in mux.overview",
      async () => {
        const overview = await call(muxOverviewRpc, {});
        const agents = overview.workspaces.flatMap((w) => w.tabs.flatMap((t) => t.agents));
        const fake = agents.find(
          (a) => a.terminalId === fakeClaudePaneId && a.kind === "claude" && (a.status === "idle" || a.status === "done"),
        );
        return fake ? true : undefined;
      },
      25_000,
    );

    const bound = await client.createAgent({
      provider: "mux-claude",
      cwd: workDir,
      workspaceId: paseoWorkspaceId,
      title: "E2E Steer Claude",
      providerOptions: { [MUX_BIND_OPTION]: { terminalId: fakeClaudePaneId, paneId: fakeClaudePaneId } },
    });
    fakeClaudeAgentId = bound.id;

    // Navigate desktop page to the bound `E2E Steer Claude` chat tab.
    const wsRow = desktopPage.getByTestId("sidebar-project-workspace-list-scroll").getByText("work", { exact: true }).last();
    await wsRow.waitFor({ state: "visible", timeout: 15_000 });
    await wsRow.click();
    const steerTab = desktopPage.getByTestId(`workspace-tab-agent_${fakeClaudeAgentId}`);
    await steerTab.waitFor({ state: "visible", timeout: 15_000 });
    await steerTab.click();
    await desktopPage.locator("[data-testid='plugin-composer-pill-paseo-mux-mux-home']:visible").first().waitFor({ state: "visible", timeout: 15_000 });

    const gateName = "fe-desktop-steer";
    const primaryPrompt = `HOLD:${gateName} desktop-primary-turn`;
    const steerPrompt = "desktop-steer-followup";
    const startedFile = join(gateDir, `${gateName}.started`);
    const releaseFile = join(gateDir, `${gateName}.release`);
    let holdSent = false;
    let steerClicked = false;

    try {
      holdSent = true;
      await client.sendMessage(fakeClaudeAgentId, primaryPrompt, { messageId: "fe-desktop-hold-1" });
      await waitFor("desktop held turn started", () => (existsSync(startedFile) ? true : undefined), 20_000);
      await waitFor(
        "desktop fake-claude agent running",
        async () => (extractAgentStatus(await client.fetchAgent(fakeClaudeAgentId)) === "running" ? true : undefined),
        15_000,
      );

      // Type follow-up into the desktop composer and click the real Paseo `Send and steer` button.
      const composer = chatComposer(desktopPage);
      await composer.waitFor({ state: "visible", timeout: 15_000 });
      await composer.click();
      await composer.fill(steerPrompt);

      const sendAndSteerBtn = desktopPage.getByRole("button", { name: "Send and steer", exact: true }).first();
      await sendAndSteerBtn.waitFor({ state: "visible", timeout: 15_000 });
      steerClicked = true;
      await sendAndSteerBtn.click();

      await waitFor(
        "backend pending steer present after clicking Send and steer",
        async () => {
          const snap = await call(muxPendingSteersRpc, { agentId: fakeClaudeAgentId });
          return snap.items.some((item) => item.text === steerPrompt) ? snap : undefined;
        },
        15_000,
      );

      const queuedPill = desktopPage.locator("[data-testid='plugin-composer-pill-paseo-mux-mux-pending-steers']:visible").first();
      await queuedPill.waitFor({ state: "visible", timeout: 15_000 });
      // biome-ignore lint/performance/useDomNodeTextContent: Playwright Locator.innerText() reads visible rendered text.
      expect((await queuedPill.innerText()).trim()).toBe("Queued (1)");

      await queuedPill.click();
      await desktopPage.getByText("Queued in Claude Code (1)", { exact: false }).first().waitFor({ state: "visible", timeout: 10_000 });
      await desktopPage.getByText(steerPrompt, { exact: false }).first().waitFor({ state: "visible", timeout: 10_000 });
      await desktopPage.getByRole("button", { name: "Copy queued message #1", exact: true }).waitFor({ state: "visible", timeout: 10_000 });
      await desktopPage.getByRole("button", { name: "Open in terminal", exact: true }).waitFor({ state: "visible", timeout: 10_000 });
      const popoverPageText = await readPageText(desktopPage);
      expect(popoverPageText).toContain("#1");
      expect(popoverPageText).toContain("Tip: Set Paseo Settings → Send behavior to Queue");

      await desktopPage.keyboard.press("Escape");
      await desktopPage.getByText("Queued in Claude Code (1)", { exact: false }).first().waitFor({ state: "detached", timeout: 10_000 });
    } finally {
      const backdrop = desktopPage.locator("[data-testid='plugin-composer-pill-paseo-mux-mux-pending-steers-popover-backdrop']").first();
      if (await backdrop.isVisible().catch(() => false)) {
        await backdrop.click({ force: true }).catch(() => desktopPage.keyboard.press("Escape").catch(() => {}));
      }
      if (holdSent) {
        await writeFile(releaseFile, "go\n", "utf8").catch(() => {});
        if (steerClicked) {
          await waitFor(
            "desktop steer drained and agent idle",
            async () => {
              const tl = await client.fetchAgentTimeline(fakeClaudeAgentId);
              const hasSteerReply = extractTimelineTexts(tl).some((t) => t.text.includes(`echo: ${steerPrompt}`));
              if (!hasSteerReply) return undefined;
              return extractAgentStatus(await client.fetchAgent(fakeClaudeAgentId)) === "idle" ? true : undefined;
            },
            25_000,
          );
          await desktopPage
            .locator("[data-testid='plugin-composer-pill-paseo-mux-mux-pending-steers']:visible")
            .waitFor({ state: "detached", timeout: 15_000 });
        }
      }
    }
  }, 90_000);

  it("restarts a bound agent in place from PaneSheet Restart agent and keeps the chat bound (Issue #192)", async () => {
    const initialEvents = await readFakeClaudeEvents(eventLogPath);
    // Use the latest startup event (from the `E2E Steer Claude` pane launched in the previous test, not any earlier cold-start probe).
    const startupEvent = [...initialEvents].reverse().find((e) => e.event === "session_init" && e.reason === "startup");
    expect(startupEvent).toBeDefined();
    const pidBefore = startupEvent!.pid;
    const sessionIdBefore = startupEvent!.newSessionId ?? startupEvent!.sessionId;

    const listTmuxPaneIds = async () => {
      const { stdout } = await tmux(["list-panes", "-a", "-F", "#{pane_id}"]);
      return stdout
        .trim()
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
    };
    const panesBefore = await listTmuxPaneIds();

    // Open Mux Overview, force a fresh overview read so `E2E Steer Claude` carries its bound `paseoAgentId`
    // (rather than a stale cached snapshot from before `client.createAgent` ran in the previous test), and open PaneSheet.
    await openMuxOverview(desktopPage, "e2e-ws");
    const refreshBeforeRestart = desktopPage
      .locator("button[aria-label='Refresh']:visible, [role='button'][aria-label='Refresh']:visible")
      .first();
    if (await refreshBeforeRestart.isVisible().catch(() => false)) {
      await refreshBeforeRestart.click();
    }
    const chatSteerBtn = desktopPage
      .locator("button[aria-label='Chat for E2E Steer Claude']:visible, [role='button'][aria-label='Chat for E2E Steer Claude']:visible")
      .first();
    await chatSteerBtn.waitFor({ state: "visible", timeout: 15_000 });
    const moreSteerBtn = desktopPage
      .locator("button[aria-label='More for E2E Steer Claude']:visible, [role='button'][aria-label='More for E2E Steer Claude']:visible")
      .first();
    await moreSteerBtn.waitFor({ state: "visible", timeout: 15_000 });
    await moreSteerBtn.click();

    const paneDialog = desktopPage.locator("[role='dialog']").first();
    await paneDialog.waitFor({ state: "visible", timeout: 10_000 });
    // Desktop rows already show inline Chat/Terminal pills, so desktop PaneSheet omits duplicate Open chat / Open in terminal buttons.
    expect(await paneDialog.locator("button, [role='button']").filter({ hasText: /^Open chat$/ }).count()).toBe(0);
    expect(await paneDialog.locator("button, [role='button']").filter({ hasText: /^Open in terminal$/ }).count()).toBe(0);
    const restartTrigger = paneDialog.locator("button, [role='button']").filter({ hasText: /^Restart agent$/ }).first();
    await restartTrigger.waitFor({ state: "visible", timeout: 10_000 });
    await restartTrigger.click();

    await paneDialog.getByText("Restart E2E Steer Claude?", { exact: false }).first().waitFor({ state: "visible", timeout: 10_000 });
    const confirmRestartBtn = paneDialog.locator("button, [role='button']").filter({ hasText: /^Restart$/ }).last();
    await confirmRestartBtn.waitFor({ state: "visible", timeout: 10_000 });
    // A confirm button ignores presses for a moment after its card opens (the tail of a double click).
    await desktopPage.waitForTimeout(600);
    await confirmRestartBtn.click();

    // Wait for old process to exit via SIGTERM and a new process to start with `--resume <sessionIdBefore>`.
    const resumedEvent = await waitFor(
      "fake-claude SIGTERM + resumed session_init with new PID",
      async () => {
        const events = await readFakeClaudeEvents(eventLogPath);
        const sawSigterm = events.some((e) => e.event === "signal" && e.signal === "SIGTERM" && e.pid === pidBefore);
        const resumed = events.find(
          (e) => e.event === "session_init" && e.reason === "resume" && e.pid !== pidBefore && (e.newSessionId ?? e.sessionId) === sessionIdBefore,
        );
        if (sawSigterm && resumed) return resumed;
        throw new Error(
          `sawSigterm=${String(sawSigterm)} resumed=${String(Boolean(resumed))} pidBefore=${pidBefore} sessionIdBefore=${sessionIdBefore} events=${JSON.stringify(events)}`,
        );
      },
      30_000,
    );
    const pidAfter = resumedEvent.pid;
    expect(pidAfter).not.toBe(pidBefore);

    // Strictly in-place restart: exact same pane set, zero extra tmux panes spawned.
    expect(await listTmuxPaneIds()).toEqual(panesBefore);

    // PaneSheet rebinds a live chat on the same pane, archives the frozen old chat, and opens the live chat.
    const reboundAgentId = await waitFor(
      "restarted pane bound to an active Paseo chat in mux.overview",
      async () => {
        const overview = await call(muxOverviewRpc, {});
        const row = overview.workspaces.flatMap((w) => w.tabs.flatMap((t) => t.agents)).find((a) => a.terminalId === fakeClaudePaneId);
        if (row?.paseoAgentId && row.paseoAgentId !== fakeClaudeAgentId) return row.paseoAgentId;
        const alerts = await readObservedAlerts(desktopPage).catch(() => []);
        throw new Error(
          `oldAgentId=${fakeClaudeAgentId} row=${JSON.stringify(row ? { terminalId: row.terminalId, kind: row.kind, status: row.status, paseoAgentId: row.paseoAgentId, inputMode: row.inputMode } : null)} alerts=${JSON.stringify(alerts.slice(-5))}`,
        );
      },
      25_000,
    );
    fakeClaudeAgentId = reboundAgentId;

    await waitFor(
      "rebound chat tab selected after PaneSheet restart",
      async () => {
        const selected = await desktopPage
          .getByTestId(`workspace-tab-agent_${reboundAgentId}`)
          .getAttribute("aria-selected")
          .catch(() => null);
        return selected === "true" ? true : undefined;
      },
      20_000,
    );

    // Send a follow-up message through the active chat composer and confirm the NEW process handles it.
    const followUp = "after-restart-followup";
    const composer = chatComposer(desktopPage);
    await composer.waitFor({ state: "visible", timeout: 15_000 });
    await composer.click();
    await composer.fill(followUp);
    const sendBtn = desktopPage.getByRole("button", { name: "Send message", exact: true }).first();
    await sendBtn.waitFor({ state: "visible", timeout: 10_000 });
    await sendBtn.click();

    await waitFor(
      "new PID received follow-up prompt and completed turn",
      async () => {
        const events = await readFakeClaudeEvents(eventLogPath);
        const handledByNewPid = events.some((e) => e.event === "prompt_received" && e.pid === pidAfter && e.text === followUp);
        if (!handledByNewPid) return undefined;
        const tl = await client.fetchAgentTimeline(reboundAgentId);
        const hasReply = extractTimelineTexts(tl).some((t) => t.text.includes(`echo: ${followUp}`));
        if (!hasReply) return undefined;
        return extractAgentStatus(await client.fetchAgent(reboundAgentId)) === "idle" ? true : undefined;
      },
      25_000,
    );
  }, 90_000);

  it("preserves model and in-place pane reuse across real Paseo Web UI /clear on a bound chat (#438)", async () => {
    const listTmuxPaneIds = async () => {
      const { stdout } = await tmux(["list-panes", "-a", "-F", "#{pane_id}"]);
      return stdout
        .trim()
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
    };
    const panesBefore = await listTmuxPaneIds();
    const eventsBefore = await readFakeClaudeEvents(eventLogPath);
    const initBefore = [...eventsBefore].reverse().find((e) => e.event === "session_init");
    expect(initBefore).toBeDefined();
    const pidBefore = initBefore!.pid;
    const sessionIdBefore = initBefore!.newSessionId ?? initBefore!.sessionId;
    const resetsBefore = eventsBefore.filter((e) => e.event === "reset_completed" && e.command === "/clear").length;

    // 1. Confirm native composer model selector displays `claude-sonnet-4-5` on the rebound chat before `/clear`.
    const modelSelector = desktopPage.locator("[data-testid='combined-model-selector']:visible").first();
    await waitFor(
      "model selector shows claude-sonnet-4-5 before /clear",
      async () => {
        if ((await modelSelector.count()) === 0) return undefined;
        // biome-ignore lint/performance/useDomNodeTextContent: Playwright Locator.innerText() reads visible rendered text.
        const text = (await modelSelector.innerText()).trim();
        return text.includes("claude-sonnet-4-5") ? text : undefined;
      },
      15_000,
    );

    // 2. Empirically check `listProviderControls` response shape against Paseo daemon with carried-over `native-default`.
    const beforeSnap = await client.fetchAgent(fakeClaudeAgentId);
    const originBefore = (
      (beforeSnap as { agent?: { options?: Record<string, unknown> }; options?: Record<string, unknown> }).agent
        ?.options ?? (beforeSnap as { options?: Record<string, unknown> }).options
    )?.muxOrigin;
    expect(originBefore).toBeDefined();
    const controlsRes = await client.listProviderControls({
      provider: "mux-claude",
      cwd: workDir,
      model: "native-default",
      providerOptions: { muxOrigin: originBefore as Record<string, unknown> },
    });
    expect(controlsRes.error ?? null).toBeNull();
    expect(controlsRes.options?.muxOrigin).toEqual(originBefore);

    // Real Claude transcripts record the permission mode; without it the origin mode is unknown and the draft's
    // default mode would (correctly) need a restart on the first message.
    const modeInit = [...eventsBefore].reverse().find((e) => e.event === "session_init" && e.transcriptPath);
    expect(modeInit?.transcriptPath).toBeTruthy();
    await appendFile(
      modeInit!.transcriptPath!,
      `${JSON.stringify({ type: "permission-mode", permissionMode: "default", sessionId: modeInit!.newSessionId ?? modeInit!.sessionId })}\n`,
      "utf8",
    );
    await waitFor("muxOrigin carries the transcript permission mode before /clear", async () => {
      const snap = await client.fetchAgent(fakeClaudeAgentId);
      const options =
        (snap as { agent?: { options?: Record<string, unknown> }; options?: Record<string, unknown> }).agent?.options ??
        (snap as { options?: Record<string, unknown> }).options;
      return (options?.muxOrigin as { mode?: string } | undefined)?.mode === "default" ? true : undefined;
    });

    // 3. Trigger real Paseo `/clear` in the Web UI composer.
    const composer = chatComposer(desktopPage);
    await composer.waitFor({ state: "visible", timeout: 15_000 });
    await composer.click();
    await composer.fill("/clear");
    const sendBtn = desktopPage.getByRole("button", { name: "Send message", exact: true }).first();
    await sendBtn.waitFor({ state: "visible", timeout: 10_000 });
    await sendBtn.click();

    // Wait for Paseo to replace the bound agent tab with a `/clear` draft (old tab detaches)
    // AND for the daemon to finish archiving the old chat before sending in the draft —
    // Paseo's Web UI detaches the old tab optimistically while `archive_agent_request` runs
    // asynchronously, and sending before archive completes looks like a live Fork on slower CI hosts.
    await desktopPage
      .getByTestId(`workspace-tab-agent_${fakeClaudeAgentId}`)
      .waitFor({ state: "detached", timeout: 15_000 });
    await waitFor(
      "old agent archivedAt set on daemon before sending in /clear draft",
      async () => {
        let snap: unknown;
        try {
          snap = await client.fetchAgent(fakeClaudeAgentId);
        } catch (err) {
          throw new Error(
            `fetchAgent(${fakeClaudeAgentId}) failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        const rec = snap as {
          agent?: { archivedAt?: string | null; status?: string | null };
          archivedAt?: string | null;
          status?: string | null;
        } | null;
        const archivedAt = rec?.agent?.archivedAt ?? rec?.archivedAt ?? null;
        if (archivedAt) return archivedAt;
        const status = rec?.agent?.status ?? rec?.status ?? null;
        throw new Error(
          `agentId=${fakeClaudeAgentId} archivedAt=${JSON.stringify(archivedAt)} status=${JSON.stringify(status)}`,
        );
      },
      10_000,
    );
    await waitFor(
      "overview row unbound from archived old agent before sending in /clear draft",
      async () => {
        const overview = await call(muxOverviewRpc, {});
        const row = overview.workspaces
          .flatMap((w) => w.tabs.flatMap((t) => t.agents))
          .find((a) => a.terminalId === fakeClaudePaneId);
        if (row?.paseoAgentId !== fakeClaudeAgentId) return true;
        const liveDaemon = await client
          .fetchAgent(fakeClaudeAgentId)
          .then((s) => {
            const rec = s as { agent?: { archivedAt?: string | null; status?: string | null }; archivedAt?: string | null; status?: string | null } | null;
            return {
              archivedAt: rec?.agent?.archivedAt ?? rec?.archivedAt ?? null,
              status: rec?.agent?.status ?? rec?.status ?? null,
            };
          })
          .catch((err) => ({ fetchError: err instanceof Error ? err.message : String(err) }));
        throw new Error(
          `oldAgentId=${fakeClaudeAgentId} pane=${fakeClaudePaneId} row=${JSON.stringify({
            terminalId: row.terminalId,
            status: row.status,
            paseoAgentId: row.paseoAgentId,
          })} daemon=${JSON.stringify(liveDaemon)}`,
        );
      },
      10_000,
    );
    await composer.waitFor({ state: "visible", timeout: 15_000 });

    // Eager `/clear`: the pane resets as soon as the draft opens, so closing the draft unsent still leaves a fresh
    // conversation in the terminal. Stage 1 logs `reset_completed`; Stage 2 relaunches with a new PID.
    const resetBeforeSend = await waitFor(
      "origin pane reset before the first message is sent",
      async () => {
        const events = await readFakeClaudeEvents(eventLogPath);
        const resets = events.filter((e) => e.event === "reset_completed" && e.command === "/clear").length;
        const lastInit = [...events].reverse().find((e) => e.event === "session_init");
        if (!(resets > resetsBefore || (lastInit && lastInit.pid !== pidBefore))) return undefined;
        return { resets, pid: lastInit?.pid };
      },
      20_000,
    );

    // The draft goes on in the same pane, so its composer still reads model, thinking level and backend as the chat did.
    const paseoKeepsModel = paseoKeepsReportedModel(PASEO_BIN);
    const composerTexts = async () => Promise.all(
      ["combined-model-selector", "agent-thinking-selector", "mux-backend-label"].map(async (testId) => {
        const item = desktopPage.locator(`[data-testid='${testId}']:visible`).first();
        // biome-ignore lint/performance/useDomNodeTextContent: Playwright Locator.innerText() reads visible rendered text.
        return (await item.count()) === 0 ? null : (await item.innerText()).trim();
      }),
    );
    await waitFor("the /clear draft to keep model, thinking and backend", async () => {
      const texts = await composerTexts();
      const keepsModel = !paseoKeepsModel || (texts[0]?.includes("claude-sonnet-4-5") && texts[1] === "High");
      if (keepsModel && texts[2] === "tmux") return true;
      throw new Error(`composer shows ${JSON.stringify(texts)}`);
    }, 15_000);
    await desktopPage.screenshot({ path: shot("438-clear-draft-composer.png") });

    const postClearPrompt = "after-webui-clear-438";
    await composer.click();
    await composer.fill(postClearPrompt);
    await sendBtn.waitFor({ state: "visible", timeout: 10_000 });
    await sendBtn.click();

    // 4. Verify in-place reuse of the exact same tmux pane (zero extra panes), Turn-1 completion,
    //    and preserved `claude-sonnet-4-5` in the native Paseo composer model selector.
    //    (Because the preceding `Restart agent` test relaunched fake-claude with `--resume`, this `/clear`
    //    takes Stage 2 in-pane restart stripping `--resume`; both Stage 1 and Stage 2 reuse the same pane.)
    const clearedAgentId = await waitFor(
      "overview bound to new post-/clear agentId on the same pane",
      async () => {
        const overview = await call(muxOverviewRpc, {});
        const row = overview.workspaces
          .flatMap((w) => w.tabs.flatMap((t) => t.agents))
          .find((a) => a.terminalId === fakeClaudePaneId);
        if (row?.paseoAgentId && row.paseoAgentId !== fakeClaudeAgentId) return row.paseoAgentId;
        throw new Error(
          `oldAgentId=${fakeClaudeAgentId} pane=${fakeClaudePaneId} row=${JSON.stringify(
            row ? { terminalId: row.terminalId, status: row.status, paseoAgentId: row.paseoAgentId } : null,
          )}`,
        );
      },
      25_000,
    );
    fakeClaudeAgentId = clearedAgentId;

    await waitFor(
      "post-/clear prompt completed on the reused pane",
      async () => {
        const events = await readFakeClaudeEvents(eventLogPath);
        const promptEvent = [...events].reverse().find((e) => e.event === "prompt_received" && e.text === postClearPrompt);
        if (!promptEvent) return undefined;
        const tl = await client.fetchAgentTimeline(clearedAgentId);
        const hasReply = extractTimelineTexts(tl).some((t) => t.text.includes(`echo: ${postClearPrompt}`));
        if (!hasReply) return undefined;
        return extractAgentStatus(await client.fetchAgent(clearedAgentId)) === "idle" ? promptEvent.pid : undefined;
      },
      25_000,
    );

    expect(await listTmuxPaneIds()).toEqual(panesBefore);
    const eventsAfter = await readFakeClaudeEvents(eventLogPath);
    const handledAfter = [...eventsAfter].reverse().find((e) => e.event === "prompt_received" && e.text === postClearPrompt);
    expect(handledAfter).toBeDefined();
    expect(handledAfter!.sessionId).not.toBe(sessionIdBefore);
    // Either Stage 1 kept pidBefore with `reset_completed`, or Stage 2 cleanly relaunched in the same pane.
    const resetsAfter = eventsAfter.filter((e) => e.event === "reset_completed" && e.command === "/clear").length;
    expect(resetsAfter > resetsBefore || handledAfter!.pid !== pidBefore).toBe(true);
    // The first message reused the eager reset instead of clearing the pane a second time.
    expect(resetsAfter).toBe(resetBeforeSend.resets);
    expect(handledAfter!.pid).toBe(resetBeforeSend.pid);

    await waitFor(
      "native Paseo composer model selector shows claude-sonnet-4-5 after /clear",
      async () => {
        if ((await modelSelector.count()) === 0) return undefined;
        // biome-ignore lint/performance/useDomNodeTextContent: Playwright Locator.innerText() reads visible rendered text.
        const text = (await modelSelector.innerText()).trim();
        return text.includes("claude-sonnet-4-5") ? text : undefined;
      },
      15_000,
    );
  }, 90_000);

  it("sends composer text, with a skill picked from the `/` menu, to the pane unchanged", async () => {
    const composer = chatComposer(desktopPage);
    const skillMenuEntry = desktopPage.getByText("E2E notes skill", { exact: false }).first();
    // Each step waits for the draft, so a lost key fails here and not later at the pane.
    const expectDraft = (text: string) => expect.poll(() => composerText(desktopPage), { timeout: 10_000 }).toBe(text);
    await composer.click();
    await composer.pressSequentially("/e2e-not");
    await skillMenuEntry.waitFor({ state: "visible", timeout: 15_000 });
    await composerPainted(desktopPage);
    await composer.press("Enter"); // picks the highlighted skill; it does not send
    await expectDraft("/e2e-notes ");
    // The menu is still up until Paseo's next paint, and would take the Shift+Enter below (#746).
    await skillMenuEntry.waitFor({ state: "hidden", timeout: 15_000 });
    const typed = 'two  spaces "quoted" back\\slash <b>&amp;</b> é中';
    await composer.pressSequentially(typed);
    await expectDraft(`/e2e-notes ${typed}`);
    await composer.press("Shift+Enter");
    await expectDraft(`/e2e-notes ${typed}\n`);
    await composer.pressSequentially("second line");
    await expectDraft(`/e2e-notes ${typed}\nsecond line`);
    await desktopPage.getByRole("button", { name: "Send message", exact: true }).first().click();

    const received = await waitFor(
      "fake-claude received the composer prompt",
      async () => (await readFakeClaudeEvents(eventLogPath)).find((e) => e.event === "prompt_received" && e.text?.includes("second line")),
      25_000,
    );
    // The pane receives a pasted line break as CR.
    expect(received.text?.replace(/\r/g, "\n")).toBe(`/e2e-notes ${typed}\nsecond line`);
    await waitFor(
      "composer prompt turn finished",
      async () => (extractAgentStatus(await client.fetchAgent(fakeClaudeAgentId)) === "idle" ? true : undefined),
      25_000,
    );
  }, 90_000);

  it("displays live permission mode updates from transcript evidence on a running mux-claude session and refuses runtime mode switches (#455)", async () => {
    if (!(await desktopPage.getByTestId("plugin-sidebar-paseo-mux-mux-agents").isVisible().catch(() => false))) {
      await approvePluginIfPrompted(desktopPage);
    }

    // Self-contained pane + bound chat so #455 never inherits tab/session state from #438.
    let modeRawPane: string | null = null;
    let modeAgentId: string | null = null;
    try {
      const eventsBefore = await readFakeClaudeEvents(eventLogPath);
      const pidsBefore = new Set(eventsBefore.map((e) => e.pid));
      const createdPane = await call(muxPaneCreateRpc, { workspaceId: tmuxWorkspaceId });
      const modePaneId = createdPane.terminalId;
      modeRawPane = modePaneId.slice("tmux:".length);
      await tmux(["select-pane", "-t", modeRawPane, "-T", "E2E Mode Claude"]);
      await tmux(["send-keys", "-t", modeRawPane, `export PATH="${binDir}:$PATH"; cd "${workDir}" && "${claudeBin}"`, "Enter"]);

      const activeInit = await waitFor(
        "dedicated fake-claude session_init with transcriptPath for #455",
        async () => {
          const events = await readFakeClaudeEvents(eventLogPath);
          return [...events]
            .reverse()
            .find((e) => e.event === "session_init" && !pidsBefore.has(e.pid) && Boolean(e.transcriptPath));
        },
        20_000,
      );
      await waitFor(
        "dedicated fake-claude pane detected as idle claude in mux.overview for #455",
        async () => {
          const overview = await call(muxOverviewRpc, {});
          const agents = overview.workspaces.flatMap((w) => w.tabs.flatMap((t) => t.agents));
          const match = agents.find(
            (a) => a.terminalId === modePaneId && a.kind === "claude" && (a.status === "idle" || a.status === "done"),
          );
          return match ? true : undefined;
        },
        25_000,
      );

      const modeBound = await client.createAgent({
        provider: "mux-claude",
        cwd: workDir,
        workspaceId: paseoWorkspaceId,
        title: "E2E Mode Claude",
        providerOptions: { [MUX_BIND_OPTION]: { terminalId: modePaneId, paneId: modePaneId } },
      });
      modeAgentId = modeBound.id;

      // Navigate explicitly to this test's own bound chat tab.
      const wsRow = desktopPage.getByTestId("sidebar-project-workspace-list-scroll").getByText("work", { exact: true }).last();
      await wsRow.waitFor({ state: "visible", timeout: 15_000 });
      await wsRow.click();
      const modeTab = desktopPage.getByTestId(`workspace-tab-agent_${modeAgentId}`);
      await modeTab.waitFor({ state: "visible", timeout: 15_000 });
      await modeTab.click();
      await desktopPage
        .locator("[data-testid='plugin-composer-pill-paseo-mux-mux-home']:visible")
        .first()
        .waitFor({ state: "visible", timeout: 15_000 });

      // Append a standalone `permission-mode` record for `acceptEdits` (distinct from both `f[0]` Plan mode and
      // default Always ask, proving live transcript evidence drives Paseo's mode display without a new turn).
      await appendFile(
        activeInit.transcriptPath!,
        `${JSON.stringify({ type: "permission-mode", permissionMode: "acceptEdits", sessionId: activeInit.newSessionId ?? activeInit.sessionId })}\n`,
        "utf8",
      );

      const modeControl = desktopPage.locator("[data-testid='mode-control']:visible").first();
      await waitFor(
        "running mux-claude chat displays live Accept file edits from transcript evidence",
        async () => {
          if ((await modeControl.count()) === 0) return undefined;
          // biome-ignore lint/performance/useDomNodeTextContent: Playwright Locator.innerText() reads visible rendered text.
          const text = (await modeControl.innerText()).trim();
          return /Accept file edits/i.test(text) ? text : undefined;
        },
        15_000,
      );
      await desktopPage.screenshot({ path: shot("05a-running-session-permission-mode-1280.png") });

      // This session was started without `--permission-mode`, so its cycle may contain Bypass (#589).
      // Click the mode control on the running session and attempt to switch to Auto mode; verify Paseo surfaces
      // the refusal toast and keeps `acceptEdits` (`Accept file edits`) unchanged.
      await modeControl.click();
      const autoOption = desktopPage.getByText(/Auto mode/i).first();
      await autoOption.waitFor({ state: "visible", timeout: 5_000 });
      await autoOption.click();
      await waitFor(
        "runtime mode change refusal toast visible and mode remains Accept file edits",
        async () => {
          const text = await readPageText(desktopPage);
          const hasRefusal =
            text.includes("This session's Shift+Tab cycle may include Bypass");
          if (!hasRefusal) return undefined;
          expect(text).not.toContain("Provider does not support session.configure");
          // biome-ignore lint/performance/useDomNodeTextContent: Playwright Locator.innerText() reads visible rendered text.
          const currentLabel = (await modeControl.innerText()).trim();
          return /Accept file edits/i.test(currentLabel) ? true : undefined;
        },
        10_000,
      );
      await desktopPage.waitForTimeout(250);
      await desktopPage.screenshot({ path: shot("05b-runtime-mode-refusal-1280.png") });

      const snap = await client.fetchAgent(modeAgentId);
      const modeId =
        (snap as { agent?: { currentModeId?: string | null }; currentModeId?: string | null } | null)?.agent
          ?.currentModeId ?? (snap as { currentModeId?: string | null } | null)?.currentModeId;
      expect(modeId).toBe("acceptEdits");
    } finally {
      if (modeAgentId) {
        await client.archiveAgent(modeAgentId).catch(() => {});
      }
      if (modeRawPane) {
        await tmux(["kill-pane", "-t", modeRawPane]).catch(() => {});
      }
    }
  }, 60_000);

  it("opens a pane in the right workspace/dir from group header + and prefills merged project groups (Issue #192, #239)", async () => {
    // --- Part C1: Single-workspace group header `+` (`mux.pane.create`) ---
    await openMuxOverview(desktopPage, "e2e-ws");
    const overviewBeforeSingle = await call(muxOverviewRpc, {});
    const singleWsBefore = overviewBeforeSingle.workspaces.find((w) => w.workspaceId === tmuxWorkspaceId);
    expect(singleWsBefore).toBeDefined();
    const existingSingleIds = new Set(singleWsBefore!.tabs.flatMap((t) => t.agents.map((a) => a.terminalId)));

    const singlePlusBtn = desktopPage
      .locator("button[aria-label='New in e2e-ws']:visible, [role='button'][aria-label='New in e2e-ws']:visible")
      .first();
    await singlePlusBtn.waitFor({ state: "visible", timeout: 15_000 });
    await singlePlusBtn.click();

    const singleDialog = desktopPage.locator("[role='dialog']").first();
    try {
      await singleDialog.waitFor({ state: "visible", timeout: 10_000 });
      // NewSheet displays the selected workspace's cwd directly underneath the workspace chips.
      await singleDialog.getByText(workDir, { exact: false }).first().waitFor({ state: "visible", timeout: 10_000 });

      await singleDialog.locator("button, [role='button']").filter({ hasText: /^Terminal$/ }).first().click();
      const openInSingleBtn = singleDialog.locator("button, [role='button']").filter({ hasText: /^Open terminal$/ }).first();
      await openInSingleBtn.waitFor({ state: "visible", timeout: 10_000 });
      await singleDialog.getByText("New tab in e2e-ws · tmux", { exact: true }).waitFor({ state: "visible", timeout: 10_000 });
      await openInSingleBtn.click();
      await singleDialog.waitFor({ state: "detached", timeout: 15_000 });
    } finally {
      if (await singleDialog.isVisible().catch(() => false)) {
        await desktopPage.keyboard.press("Escape").catch(() => {});
        await singleDialog.waitFor({ state: "detached", timeout: 5_000 }).catch(() => {});
      }
    }
    await desktopPage.locator(".xterm:visible, .xterm-screen:visible, .xterm-rows:visible").first().waitFor({ state: "visible", timeout: 20_000 });

    const createdSinglePane = await waitFor(
      "new pane created in e2e-ws workspace via group header +",
      async () => {
        const ov = await call(muxOverviewRpc, {});
        const ws = ov.workspaces.find((w) => w.workspaceId === tmuxWorkspaceId);
        const added = ws?.tabs.flatMap((t) => t.agents).find((a) => !existingSingleIds.has(a.terminalId));
        return added ?? undefined;
      },
      15_000,
    );
    expect(createdSinglePane.cwd).toBe(workDir);

    // --- Part C2: Merged multi-backend Project group header `+` prefill (#239) ---
    await call(muxWorkspaceCreateRpc, { cwd: mergedDir, label: "merged-proj", backend: "tmux" });
    await call(muxWorkspaceCreateRpc, { cwd: mergedDir, label: "merged-proj", backend: "herdr-core" });
    const countMergedPanes = async () => {
      const ov = await call(muxOverviewRpc, {});
      return ov.workspaces.flatMap((w) => w.tabs.flatMap((t) => t.agents)).filter((a) => a.cwd === mergedDir).length;
    };
    const mergedPanesBefore = await waitFor(
      "both merged-proj workspaces visible in mux.overview",
      async () => {
        const count = await countMergedPanes();
        return count >= 2 ? count : undefined;
      },
      15_000,
    );

    await openMuxOverview(desktopPage, "e2e-ws");
    const refreshBtn = desktopPage.locator("button[aria-label='Refresh']:visible, [role='button'][aria-label='Refresh']:visible").first();
    if (await refreshBtn.isVisible().catch(() => false)) {
      await refreshBtn.click();
    }
    // Wait until BOTH backends have arrived in the merged project header before clicking `+`
    // (under live push subscriptions, the first workspace push can render `New in merged-proj`
    // before the second workspace merges into the group).
    const mergedHeader = desktopPage
      .locator("[role='heading'][aria-label*='merged-proj'][aria-label*='herdr-core'][aria-label*='tmux']:visible")
      .first();
    await mergedHeader.waitFor({ state: "visible", timeout: 20_000 });
    const mergedPlusBtn = desktopPage
      .locator("button[aria-label='New in merged-proj']:visible, [role='button'][aria-label='New in merged-proj']:visible")
      .first();
    await mergedPlusBtn.waitFor({ state: "visible", timeout: 20_000 });
    await mergedPlusBtn.click();

    const mergedDialog = desktopPage.locator("[role='dialog']").first();
    try {
      await mergedDialog.waitFor({ state: "visible", timeout: 10_000 });

      // PR #239: merged group sharing one local directory prefills `New folder…` (the `Folder` field only
      // renders when `where.kind === "folder"`) with that directory and exposes Backend choices.
      const folderInput = mergedDialog.getByLabel("Folder", { exact: true });
      await folderInput.waitFor({ state: "visible", timeout: 10_000 });
      expect(await folderInput.inputValue()).toBe(mergedDir);
      await mergedDialog.locator("[aria-label^='Backend, ']").first().click();
      // biome-ignore lint/performance/useDomNodeTextContent: Playwright Locator.innerText() reads visible rendered text.
      const mergedDialogText = await mergedDialog.innerText();
      expect(mergedDialogText).toContain("Auto");
      expect(mergedDialogText).toContain("herdr-core");
      expect(mergedDialogText).toContain("tmux");

      await mergedDialog.locator("button, [role='button']").filter({ hasText: /^Terminal$/ }).first().click();
      await mergedDialog.locator("button, [role='button']").filter({ hasText: /^tmux$/ }).first().click();
      const openMergedBtn = mergedDialog.locator("button, [role='button']").filter({ hasText: /^Open terminal$/ }).first();
      await openMergedBtn.waitFor({ state: "visible", timeout: 10_000 });
      await openMergedBtn.click();
      await mergedDialog.waitFor({ state: "detached", timeout: 15_000 });
    } finally {
      if (await mergedDialog.isVisible().catch(() => false)) {
        await desktopPage.keyboard.press("Escape").catch(() => {});
        await mergedDialog.waitFor({ state: "detached", timeout: 5_000 }).catch(() => {});
      }
    }
    await desktopPage.locator(".xterm:visible, .xterm-screen:visible, .xterm-rows:visible").first().waitFor({ state: "visible", timeout: 20_000 });

    await waitFor(
      "new pane opened in mergedDir from merged-group + prefill",
      async () => ((await countMergedPanes()) >= mergedPanesBefore + 1 ? true : undefined),
      15_000,
    );
  }, 90_000);

  it("never leaks requestType= or code=handler_error in user-visible error toasts or alerts (Issue #192)", async () => {
    await openMuxOverview(desktopPage, "e2e-ws");
    await desktopPage.locator("button:visible, [role='button']:visible").filter({ hasText: /^\+\s*New$/ }).first().click();
    const dialog = desktopPage.locator("[role='dialog']").first();
    await dialog.waitFor({ state: "visible", timeout: 10_000 });

    await dialog.locator("button, [role='button']").filter({ hasText: /^Terminal$/ }).first().click();
    await dialog.locator("button, [role='button'], [role='radio']").filter({ hasText: /^New folder…$/ }).first().click();
    const badFolder = join(root, "does-not-exist-e2e");
    const folderInput = dialog.getByLabel("Folder", { exact: true });
    await folderInput.waitFor({ state: "visible", timeout: 10_000 });
    await folderInput.fill(badFolder);

    const submitBtn = dialog.locator("button, [role='button']").filter({ hasText: /^Open terminal$/ }).first();
    await submitBtn.waitFor({ state: "visible", timeout: 10_000 });
    await submitBtn.click();

    // Server `mux.workspace.create` throws `<badFolder> is not an existing folder` via `plugin.rpc.invoke.request` (`handler_error`).
    const toastText = await waitFor(
      "human-readable error toast for non-existent folder",
      async () => {
        const toast = desktopPage.locator("[data-testid='app-toast']").first();
        if (!(await toast.isVisible().catch(() => false))) return undefined;
        // biome-ignore lint/performance/useDomNodeTextContent: Playwright Locator.innerText() reads visible rendered text.
        const text = (await toast.innerText()).replace(/\s+/g, " ").trim();
        return text.includes("is not an existing folder") ? text : undefined;
      },
      15_000,
    );
    expect(toastText).toContain("is not an existing folder");
    expect(toastText).not.toMatch(/requestType=|code=handler_error/i);

    const dialogAlertTexts = await dialog.locator("[role='alert']").allInnerTexts();
    expect(dialogAlertTexts.some((t) => t.includes("is not an existing folder"))).toBe(true);
    for (const alertText of dialogAlertTexts) {
      expect(alertText).not.toMatch(/requestType=|code=handler_error/i);
    }

    await desktopPage.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached", timeout: 10_000 });

    const observedAlerts = await readObservedAlerts(desktopPage);
    expect(observedAlerts.some((text) => text.includes("is not an existing folder"))).toBe(true);
    for (const text of observedAlerts) {
      expect(text, `leaked RPC protocol metadata in alert/toast: ${text}`).not.toMatch(/requestType=|code=handler_error/i);
    }
  }, 60_000);

  it("exposes live aria-selected / aria-checked states in real DOM and opens/closes all sheets cleanly without Blocked aria-hidden warnings (Issue #249)", async () => {
    await openMuxOverview(desktopPage, "e2e-ws");

    // 1. Overview Status filter tabs: verify real DOM role='tab' + aria-selected initially and on switch.
    // Scope to visible tablists because Paseo keeps previously mounted screens in the DOM.
    const readTabs = async (tablistLabel: string) =>
      await desktopPage
        .locator(`[role='tablist'][aria-label='${tablistLabel}']:visible [role='tab']:visible`)
        .evaluateAll((els) =>
          els.map((el) => ({
            label: el.getAttribute("aria-label") || (el.textContent || "").replace(/\s+/g, " ").trim(),
            role: el.getAttribute("role"),
            ariaSelected: el.getAttribute("aria-selected"),
          })),
        );

    const statusTabsLocator = desktopPage.locator("[role='tablist'][aria-label='Status']:visible [role='tab']:visible");
    const initialStatusTabs = await readTabs("Status");
    expect(initialStatusTabs.length).toBeGreaterThanOrEqual(3);
    const allTab = initialStatusTabs.find((tab) => tab.label.startsWith("All"));
    const needsYouTab = initialStatusTabs.find((tab) => tab.label.startsWith("Needs you"));
    expect(allTab?.ariaSelected).toBe("true");
    expect(needsYouTab?.ariaSelected).toBe("false");

    await statusTabsLocator.filter({ hasText: "Needs you" }).first().click();
    const afterNeedsYouTabs = await readTabs("Status");
    expect(afterNeedsYouTabs.find((tab) => tab.label.startsWith("Needs you"))?.ariaSelected).toBe("true");
    expect(afterNeedsYouTabs.find((tab) => tab.label.startsWith("All"))?.ariaSelected).toBe("false");

    await desktopPage
      .locator("[role='tablist'][aria-label='Status']:visible [role='tab'][aria-label^='All,']:visible")
      .first()
      .click();
    const resetStatusTabs = await readTabs("Status");
    expect(resetStatusTabs.find((tab) => tab.label.startsWith("All"))?.ariaSelected).toBe("true");

    // Also verify FilterSheet Host (radiogroup) & Backend (tablist) + active dismissible pill in the single-row header.
    const filterTrigger = desktopPage.locator("[aria-label='Filter panes']:visible").first();
    await filterTrigger.waitFor({ state: "visible", timeout: 10_000 });
    await filterTrigger.click();
    const filterDialog = desktopPage.locator("[role='dialog']:visible").first();
    await filterDialog.waitFor({ state: "visible", timeout: 10_000 });
    await filterDialog.locator("[role='radiogroup'][aria-label='Host']").waitFor({ state: "visible", timeout: 10_000 });
    const backendTabs = await readTabs("Backend");
    if (backendTabs.length >= 2) {
      expect(backendTabs.find((tab) => tab.label.startsWith("All"))?.ariaSelected).toBe("true");
      expect(backendTabs.some((tab) => !tab.label.startsWith("All") && tab.ariaSelected === "false")).toBe(true);
      await filterDialog.locator("[role='tablist'][aria-label='Backend'] [role='tab']").filter({ hasText: "tmux" }).first().click();
      await filterDialog.locator("button, [role='button']").filter({ hasText: /^Done$/ }).first().click();
      await filterDialog.waitFor({ state: "detached", timeout: 10_000 });
      const clearBackendPill = desktopPage.locator("[aria-label='Clear backend filter: tmux']:visible").first();
      await clearBackendPill.waitFor({ state: "visible", timeout: 10_000 });
      await desktopPage.locator("[aria-label='Filter panes (1 active)']:visible").first().waitFor({ state: "visible", timeout: 10_000 });
      await clearBackendPill.click();
      await filterTrigger.waitFor({ state: "visible", timeout: 10_000 });
    } else {
      await filterDialog.locator("button, [role='button']").filter({ hasText: /^Done$/ }).first().click();
      await filterDialog.waitFor({ state: "detached", timeout: 10_000 });
    }

    // 2. SortSheet: verify real DOM role='radio' + aria-checked and Order role='tab' + aria-selected,
    // plus open/close via both Done button click and Escape key.
    const sortTrigger = desktopPage.locator("[aria-label^='Sort and group:']:visible").first();
    await sortTrigger.waitFor({ state: "visible", timeout: 10_000 });
    await sortTrigger.click();
    const sortDialog = desktopPage.locator("[role='dialog']:visible").first();
    await sortDialog.waitFor({ state: "visible", timeout: 10_000 });

    const readSortRadios = async () =>
      await sortDialog
        .locator("[role='radiogroup'][aria-label='Group by'] [role='radio']")
        .evaluateAll((els) =>
          els.map((el) => ({
            label: el.getAttribute("aria-label") || (el.textContent || "").replace(/\s+/g, " ").trim(),
            ariaChecked: el.getAttribute("aria-checked"),
          })),
        );

    const initialRadios = await readSortRadios();
    expect(initialRadios.length).toBe(6);
    expect(initialRadios.find((r) => r.label.startsWith("Project"))?.ariaChecked).toBe("true");
    expect(initialRadios.find((r) => r.label.startsWith("Status"))?.ariaChecked).toBe("false");
    expect(initialRadios.find((r) => r.label.startsWith("Activity"))?.ariaChecked).toBe("false");

    const initialOrderTabs = await readTabs("Order");
    expect(initialOrderTabs.length).toBe(2);
    expect(initialOrderTabs.filter((t) => t.ariaSelected === "true")).toHaveLength(1);
    expect(initialOrderTabs.filter((t) => t.ariaSelected === "false")).toHaveLength(1);

    await sortDialog.locator("[role='radio']").filter({ hasText: "Activity" }).first().click();
    const afterActivityRadios = await readSortRadios();
    expect(afterActivityRadios.find((r) => r.label.startsWith("Activity"))?.ariaChecked).toBe("true");
    expect(afterActivityRadios.find((r) => r.label.startsWith("Project"))?.ariaChecked).toBe("false");

    // Restore Project grouping and close via Done button click.
    await sortDialog.locator("[role='radio']").filter({ hasText: "Project" }).first().click();
    await sortDialog.locator("button, [role='button']").filter({ hasText: /^Done$/ }).first().click();
    await sortDialog.waitFor({ state: "detached", timeout: 10_000 });

    // Reopen SortSheet and close via Escape.
    await sortTrigger.click();
    await sortDialog.waitFor({ state: "visible", timeout: 10_000 });
    await desktopPage.keyboard.press("Escape");
    await sortDialog.waitFor({ state: "detached", timeout: 10_000 });

    // 3. PaneSheet inline close confirmation checkbox (no inline × button on the row; Close lives under ···):
    // open on a pane bound to a Paseo chat so the archive checkbox renders, verify real DOM role='checkbox' + aria-checked toggling,
    // and verify Cancel + Escape dismissal.
    const ov = await call(muxOverviewRpc, {});
    const linkedAgent = ov.workspaces
      .flatMap((w) => w.tabs.flatMap((t) => t.agents))
      .find((a) => Boolean(a.paseoAgentId));
    expect(linkedAgent).toBeDefined();
    const linkedLabel = agentLabel(linkedAgent!);
    expect(
      await desktopPage
        .locator(
          `button[aria-label=${JSON.stringify(`Close ${linkedLabel}`)}]:visible, [role='button'][aria-label=${JSON.stringify(`Close ${linkedLabel}`)}]:visible`,
        )
        .count(),
    ).toBe(0);

    const moreLinkedBtn = desktopPage
      .locator(
        `button[aria-label=${JSON.stringify(`More for ${linkedLabel}`)}]:visible, [role='button'][aria-label=${JSON.stringify(`More for ${linkedLabel}`)}]:visible`,
      )
      .first();
    await moreLinkedBtn.waitFor({ state: "visible", timeout: 10_000 });
    await moreLinkedBtn.click();
    const paneDialog = desktopPage.locator("[role='dialog']:visible").first();
    await paneDialog.waitFor({ state: "visible", timeout: 10_000 });
    await paneDialog.locator("button, [role='button']").filter({ hasText: /^Close pane$/ }).first().click();
    const inlineCheckbox = paneDialog.locator("[role='checkbox']").first();
    await inlineCheckbox.waitFor({ state: "visible", timeout: 10_000 });
    expect(await inlineCheckbox.getAttribute("aria-checked")).toBe("true");
    await inlineCheckbox.click();
    expect(await inlineCheckbox.getAttribute("aria-checked")).toBe("false");
    await inlineCheckbox.click();
    expect(await inlineCheckbox.getAttribute("aria-checked")).toBe("true");
    await paneDialog.locator("button, [role='button']").filter({ hasText: /^Cancel$/ }).first().click();
    await paneDialog.locator("button, [role='button']").filter({ hasText: /^Close pane$/ }).first().waitFor({ state: "visible", timeout: 10_000 });
    const paneCloseBtn = paneDialog.locator("button[aria-label='Close'], [role='button'][aria-label='Close']").first();
    if (await paneCloseBtn.isVisible().catch(() => false)) {
      await paneCloseBtn.click();
    } else {
      await desktopPage.keyboard.press("Escape");
    }
    await paneDialog.waitFor({ state: "detached", timeout: 10_000 });

    // 5. BackendsSheet & NewSheet open/close via both click and Escape (exercising focus transitions).
    const backendsTrigger = desktopPage.locator("[aria-label^='Backends:']:visible").first();
    await backendsTrigger.waitFor({ state: "visible", timeout: 10_000 });
    await backendsTrigger.click();
    const backendsDialog = desktopPage.locator("[role='dialog']:visible").first();
    await backendsDialog.waitFor({ state: "visible", timeout: 10_000 });
    await backendsDialog.locator("button[aria-label='Close'], [role='button'][aria-label='Close']").first().click();
    await backendsDialog.waitFor({ state: "detached", timeout: 10_000 });

    await backendsTrigger.click();
    await backendsDialog.waitFor({ state: "visible", timeout: 10_000 });
    await desktopPage.keyboard.press("Escape");
    await backendsDialog.waitFor({ state: "detached", timeout: 10_000 });

    const newTrigger = desktopPage.locator("button:visible, [role='button']:visible").filter({ hasText: /^\+\s*New$/ }).first();
    await newTrigger.click();
    const newDialog = desktopPage.locator("[role='dialog']:visible").first();
    await newDialog.waitFor({ state: "visible", timeout: 10_000 });
    await newDialog.getByLabel("Name", { exact: true }).focus();
    await newDialog.locator("button[aria-label='Close'], [role='button'][aria-label='Close']").first().click();
    await newDialog.waitFor({ state: "detached", timeout: 10_000 });

    await newTrigger.click();
    await newDialog.waitFor({ state: "visible", timeout: 10_000 });
    await newDialog.getByLabel("Name", { exact: true }).focus();
    await desktopPage.keyboard.press("Escape");
    await newDialog.waitFor({ state: "detached", timeout: 10_000 });
  }, 60_000);

  it("renders live hook approval card, updates DecisionRow confirmation in place without duplicating rows, and fits 360px narrow mobile", async () => {
    const rawPane = claudeTrustPaneId.slice("tmux:".length);
    const paneNum = rawPane.replace(/^%/, "");
    const claudeSessionId = "e2e-claude-session-1";
    const claudeSessionsDir = join(root, "h", ".claude", "sessions");
    const sessionFiles = readdirSync(claudeSessionsDir).filter((name) => name.endsWith(".json"));
    let claudePid = 0;
    for (const file of sessionFiles) {
      const parsed = JSON.parse(await readFile(join(claudeSessionsDir, file), "utf8")) as { pid?: number; sessionId?: string };
      if (parsed.sessionId === claudeSessionId && typeof parsed.pid === "number" && parsed.pid > 0) {
        claudePid = parsed.pid;
        break;
      }
    }
    expect(claudePid, "live stub claude PID").toBeGreaterThan(0);

    const resolvedSocket = resolveHookSocketPath({ env, home: env.HOME });
    expect(resolvedSocket.ok, "hook decision socket path resolution").toBe(true);
    if (!resolvedSocket.ok) throw new Error(resolvedSocket.message);
    const hookSocketPath = resolvedSocket.socketPath;
    await waitFor("hook decision Unix socket listening", () => (existsSync(hookSocketPath) ? true : undefined), 15_000);

    const eventsDir = join(root, "s", "paseo-mux", "tmux-events");
    await mkdir(eventsDir, { recursive: true, mode: 0o700 });
    await chmod(eventsDir, 0o700);

    const openSockets = new Set<net.Socket>();
    const sendHookPermissionRequest = (params: {
      nonce: string;
      toolName: "Bash" | "Edit" | "Write" | "NotebookEdit";
      toolInput: Record<string, unknown>;
    }): { reply: Promise<Record<string, unknown>>; close: () => void } => {
      const sock = net.createConnection({ path: hookSocketPath });
      openSockets.add(sock);
      sock.setEncoding("utf8");
      const reply = new Promise<Record<string, unknown>>((resolveReply, rejectReply) => {
        let buffer = "";
        sock.once("connect", () => {
          const wire = {
            v: 1,
            nonce: params.nonce,
            agent: "claude",
            event: "PermissionRequest",
            pane: { tmux: rawPane },
            sessionId: claudeSessionId,
            ts: Date.now(),
            pid: claudePid,
            ancestors: [claudePid],
            toolName: params.toolName,
            toolInput: params.toolInput,
          };
          sock.write(`${JSON.stringify(wire)}\n`);
        });
        sock.on("data", (chunk: string) => {
          buffer += chunk;
          const nl = buffer.indexOf("\n");
          if (nl < 0) return;
          const line = buffer.slice(0, nl).trim();
          sock.end();
          try {
            resolveReply(JSON.parse(line) as Record<string, unknown>);
          } catch (err) {
            rejectReply(err);
          }
        });
        sock.once("error", rejectReply);
        sock.once("close", () => {
          openSockets.delete(sock);
        });
      });
      return {
        reply,
        close: () => {
          openSockets.delete(sock);
          if (!sock.destroyed) sock.destroy();
        },
      };
    };

    const writePostToolUseEvent = async (toolName: string, hexTag: string): Promise<void> => {
      const ts = Date.now() + 50;
      const filePath = join(eventsDir, `pane-${paneNum}-${ts}-ev-${claudePid}-${hexTag}.json`);
      const record = {
        v: 1,
        paneId: rawPane,
        agent: "claude",
        event: "PostToolUse",
        sessionId: claudeSessionId,
        ts,
        pid: claudePid,
        ancestors: [claudePid],
        toolName,
      };
      await writeFile(filePath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
      await chmod(filePath, 0o600);
    };

    // A DecisionRow is the element whose accessibility label carries the request title; `text` is what it shows.
    const decisionRows = async (page: Page, title: string): Promise<Array<{ label: string; lines: string[] }>> =>
      await page.evaluate<Array<{ label: string; lines: string[] }>>(
        `(() => [...document.querySelectorAll("[aria-label]")]
          .filter((el) => el.getAttribute("aria-label").includes(${JSON.stringify(title)}))
          .map((el) => ({
            label: el.getAttribute("aria-label"),
            lines: el.innerText.split("\\n").map((line) => line.trim()).filter(Boolean),
          })))()`,
      );

    let mobileContext: BrowserContext | null = null;
    try {
      // Navigate Desktop (1280×800) to `E2E Trust Approval` chat so an active-viewing lease is held.
      const wsRow = desktopPage.getByTestId("sidebar-project-workspace-list-scroll").getByText("work", { exact: true }).last();
      await wsRow.waitFor({ state: "visible", timeout: 15_000 });
      await wsRow.click();
      const trustTab = desktopPage.getByTestId(`workspace-tab-agent_${trustAgentId}`);
      await trustTab.waitFor({ state: "visible", timeout: 15_000 });
      await trustTab.click();
      await desktopPage.locator("[data-testid='plugin-composer-pill-paseo-mux-mux-home']:visible").first().waitFor({
        state: "visible",
        timeout: 15_000,
      });
      await desktopPage.waitForTimeout(500);

      // 1. Live hook approval card (Bash) -> click Allow once -> pending -> PostToolUse -> confirmed IN PLACE (1 row, no duplicate).
      const req1 = sendHookPermissionRequest({
        nonce: "fe-hook-1",
        toolName: "Bash",
        toolInput: { command: "echo hook-confirm-e2e" },
      });
      await waitFor(
        "live hook approval card rendered on desktop",
        async () => {
          const text = await readPageText(desktopPage);
          const hasHookPreface = text.includes("Via hook · one-time allow only · falls back to terminal in 30s (or decide in the terminal).");
          const hasCmd = text.includes("echo hook-confirm-e2e");
          return hasHookPreface && hasCmd ? true : undefined;
        },
        20_000,
      );
      const allowOnceBtn1 = desktopPage.getByRole("button", { name: "Allow once", exact: true }).last();
      await allowOnceBtn1.waitFor({ state: "visible", timeout: 10_000 });
      await desktopPage.screenshot({ path: shot("08a-hook-approval-card-1280.png") });
      await allowOnceBtn1.click();

      const reply1 = await req1.reply;
      expect(reply1).toMatchObject({ v: 1, nonce: "fe-hook-1", action: "allow" });
      expect(reply1).not.toHaveProperty("updatedPermissions");
      expect(reply1).not.toHaveProperty("updatedInput");

      await waitFor(
        "pending hook DecisionRow rendered after Allow",
        async () => {
          const [row] = await decisionRows(desktopPage, "Claude Code: Allow Bash");
          return row?.label.startsWith("Allow sent to Claude Code via hook, Awaiting confirmation") &&
            row.lines.includes("Allow sent to Claude Code via hook") &&
            row.lines.includes("Awaiting confirmation") &&
            !row.lines.includes("Approved")
            ? true
            : undefined;
        },
        15_000,
      );

      await writePostToolUseEvent("Bash", "a1b2c3d1");
      await waitFor(
        "hook DecisionRow updated in place from pending to confirmed",
        async () => {
          const [row] = await decisionRows(desktopPage, "Claude Code: Allow Bash");
          return row?.label.startsWith("Approved in Paseo via hook, Confirmed") &&
            row.lines.includes("Approved") &&
            row.lines.includes("Confirmed") &&
            row.lines.includes("Claude Code · via hook") &&
            !row.lines.includes("Allow sent to Claude Code via hook")
            ? true
            : undefined;
        },
        15_000,
      );
      expect(await decisionRows(desktopPage, "Claude Code: Allow Bash"), "no duplicate row after confirmation update").toHaveLength(1);

      // 2. Live hook approval (Edit) -> click Deny -> contradicting PostToolUse -> contradicted IN PLACE.
      const req2 = sendHookPermissionRequest({
        nonce: "fe-hook-2",
        toolName: "Edit",
        toolInput: { file_path: "/tmp/hook-e2e.ts", old_string: "a", new_string: "b" },
      });
      await waitFor(
        "live hook Edit approval card rendered",
        async () => {
          const text = await readPageText(desktopPage);
          return text.includes("Claude Code: Allow Edit") && text.includes("Via hook · one-time allow only") ? true : undefined;
        },
        15_000,
      );
      await desktopPage.getByRole("button", { name: "Deny", exact: true }).last().click();
      const reply2 = await req2.reply;
      expect(reply2).toMatchObject({ v: 1, nonce: "fe-hook-2", action: "deny" });

      await writePostToolUseEvent("Edit", "a1b2c3d2");
      await waitFor(
        "hook DecisionRow updated in place to contradicted",
        async () => {
          const text = await readPageText(desktopPage);
          return text.includes("The terminal answered first; Paseo's choice was not applied") && text.includes("Not applied")
            ? true
            : undefined;
        },
        15_000,
      );
      expect(await decisionRows(desktopPage, "Claude Code: Allow Edit"), "no duplicate row after contradicted update").toHaveLength(1);

      // 3. Live hook approval (Write) -> click Allow once -> no PostToolUse -> settles to unconfirmed after 15s window.
      const req3 = sendHookPermissionRequest({
        nonce: "fe-hook-3",
        toolName: "Write",
        toolInput: { file_path: "/tmp/hook-unconfirmed.txt", content: "hi" },
      });
      await waitFor(
        "live hook Write approval card rendered",
        async () => {
          const text = await readPageText(desktopPage);
          return text.includes("Claude Code: Allow Write") && text.includes("Via hook · one-time allow only") ? true : undefined;
        },
        15_000,
      );
      await desktopPage.getByRole("button", { name: "Allow once", exact: true }).last().click();
      const reply3 = await req3.reply;
      expect(reply3).toMatchObject({ v: 1, nonce: "fe-hook-3", action: "allow" });

      await waitFor(
        "hook DecisionRow settled to unconfirmed after confirmation window",
        async () => {
          const text = await readPageText(desktopPage);
          return text.includes("Sent via hook; Claude Code did not confirm. Check the terminal") && text.includes("Unconfirmed")
            ? true
            : undefined;
        },
        25_000,
      );
      expect(await decisionRows(desktopPage, "Claude Code: Allow Write"), "no duplicate row after unconfirmed update").toHaveLength(1);

      // 4. Live hook approval (NotebookEdit) -> click Allow once -> stays pending so all 4 confirmation states are visible together.
      const req4 = sendHookPermissionRequest({
        nonce: "fe-hook-4",
        toolName: "NotebookEdit",
        toolInput: { notebook_path: "/tmp/demo.ipynb", new_source: "print(1)" },
      });
      await waitFor(
        "live hook NotebookEdit approval card rendered",
        async () => {
          const text = await readPageText(desktopPage);
          return text.includes("Claude Code: Allow NotebookEdit") && text.includes("Via hook · one-time allow only")
            ? true
            : undefined;
        },
        15_000,
      );
      await desktopPage.getByRole("button", { name: "Allow once", exact: true }).last().click();
      const reply4 = await req4.reply;
      expect(reply4).toMatchObject({ v: 1, nonce: "fe-hook-4", action: "allow" });

      await waitFor(
        "all 4 confirmation states visible together on desktop",
        async () => {
          const text = await readPageText(desktopPage);
          return text.includes("Confirmed") &&
            text.includes("Not applied") &&
            text.includes("Unconfirmed") &&
            text.includes("Awaiting confirmation")
            ? true
            : undefined;
        },
        15_000,
      );
      await desktopPage.waitForTimeout(250);
      await desktopPage.screenshot({ path: shot("08b-decision-rows-1280.png") });

      // 5. Narrow mobile (360×800): verify DecisionRows & badges fit with zero horizontal overflow, plus live hook card.
      const narrowWidth = 360;
      mobileContext = await browser!.newContext({
        viewport: { width: narrowWidth, height: 800 },
        isMobile: true,
        hasTouch: true,
      });
      const mobilePage = await preparePage(mobileContext, origin, browserLogs, "mobile-360-decisions");
      await approvePluginIfPrompted(mobilePage);
      await openMuxOverview(mobilePage, "e2e-ws");
      const openBlockedBtn = mobilePage.locator("button, [role='button']").filter({ hasText: /^Open$/ }).first();
      await openBlockedBtn.waitFor({ state: "visible", timeout: 15_000 });
      await openBlockedBtn.tap();

      await waitFor(
        "360px mobile renders DecisionRows with transport and confirmation badges",
        async () => {
          const text = await readPageText(mobilePage);
          return text.includes("The terminal answered first; Paseo's choice was not applied") &&
            text.includes("Sent via hook; Claude Code did not confirm. Check the terminal") &&
            text.includes("via hook") &&
            text.includes("Not applied") &&
            text.includes("Unconfirmed")
            ? true
            : undefined;
        },
        20_000,
      );
      await mobilePage.waitForTimeout(250);
      expect(
        await mobilePage.evaluate<number>("document.documentElement.scrollWidth"),
        "360px mobile DecisionRow horizontal overflow",
      ).toBeLessThanOrEqual(narrowWidth);

      const badgeRects = await mobilePage.evaluate<Array<{ text: string; left: number; right: number; width: number }>>(
        `(() => {
          const labels = new Set(["Confirmed", "Not applied", "Unconfirmed", "Awaiting confirmation"]);
          const out = [];
          for (const el of document.querySelectorAll("*")) {
            if (el.childElementCount !== 0) continue;
            const text = (el.textContent || "").trim();
            // The transport sits in the muted "<Agent> · via hook" text rather than in a badge of its own.
            if (!labels.has(text) && !text.endsWith("· via hook")) continue;
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            out.push({ text, left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width) });
          }
          return out;
        })()`,
      );
      expect(badgeRects.length, "visible decision badges on 360px mobile").toBeGreaterThanOrEqual(4);
      expect(badgeRects.some((rect) => rect.text.endsWith("· via hook")), "visible transport text on 360px mobile").toBe(true);
      for (const rect of badgeRects) {
        expect(rect.left, `360px badge "${rect.text}" left`).toBeGreaterThanOrEqual(0);
        expect(rect.right, `360px badge "${rect.text}" right`).toBeLessThanOrEqual(narrowWidth + 1);
      }
      await mobilePage.getByText("Sent via hook; Claude Code did not confirm. Check the terminal", { exact: false }).first().scrollIntoViewIfNeeded();
      await mobilePage.waitForTimeout(250);
      await mobilePage.screenshot({ path: shot("08c-decision-rows-360.png") });

      // Live hook approval card on 360px mobile: verify channel preface + buttons fit without overflow, then Deny cleanly.
      const req5 = sendHookPermissionRequest({
        nonce: "fe-hook-5",
        toolName: "Bash",
        toolInput: { command: "echo mobile-hook-card" },
      });
      await waitFor(
        "live hook approval card rendered on 360px mobile",
        async () => {
          const text = await readPageText(mobilePage);
          return text.includes("Via hook · one-time allow only · falls back to terminal in 30s (or decide in the terminal).") &&
            text.includes("echo mobile-hook-card")
            ? true
            : undefined;
        },
        15_000,
      );
      await mobilePage.waitForTimeout(250);
      expect(
        await mobilePage.evaluate<number>("document.documentElement.scrollWidth"),
        "360px mobile live hook card horizontal overflow",
      ).toBeLessThanOrEqual(narrowWidth);
      await mobilePage.screenshot({ path: shot("08d-hook-approval-card-360.png") });

      await mobilePage.getByRole("button", { name: "Deny", exact: true }).last().tap();
      const reply5 = await req5.reply;
      expect(reply5).toMatchObject({ v: 1, nonce: "fe-hook-5", action: "deny" });
    } finally {
      for (const sock of openSockets) {
        if (!sock.destroyed) sock.destroy();
      }
      await mobileContext?.close().catch(() => {});
    }
  }, 120_000);

  it("shows Close panel pill, hides on close, and reappears when panel reopens in the same chat (#532)", async () => {
    if (!(await desktopPage.getByTestId("plugin-sidebar-paseo-mux-mux-agents").isVisible().catch(() => false))) {
      await approvePluginIfPrompted(desktopPage);
    }

    // Prepare a deterministic PTY-replayed Claude pane using real recorded `/config` panel and idle captures (zero LLM tokens).
    const claudeSessionsDir = join(root, "h", ".claude", "sessions");
    const claudeProjectDir = join(root, "h", ".claude", "projects", workDir.replace(/[^A-Za-z0-9]/g, "-"));
    await mkdir(claudeSessionsDir, { recursive: true });
    await mkdir(claudeProjectDir, { recursive: true });

    const panelSessionId = "e2e-close-panel-1";
    await writeFile(
      join(claudeProjectDir, `${panelSessionId}.jsonl`),
      `${JSON.stringify({
        type: "assistant",
        uuid: "a-panel-1",
        parentUuid: null,
        timestamp: "2026-10-01T10:05:00.000Z",
        message: {
          id: "msg-e2e-panel-1",
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: [{ type: "text", text: "Ready for panel test." }],
          stop_reason: "end_turn",
        },
      })}\n`,
      "utf8",
    );

    const replayDir = join(binDir, "claude-code");
    await mkdir(replayDir, { recursive: true });
    const replayScriptBin = join(replayDir, "replay-close-panel.mjs");
    const replaySource = await readFile(TUI_REPLAY_PTY_SCRIPT, "utf8");
    await writeFile(replayScriptBin, replaySource, "utf8");
    await chmod(replayScriptBin, 0o755);

    const panelScreen = await readFile(CLAUDE_CONFIG_PANEL_FIXTURE_PATH, "utf8");
    const idleScreen = await readFile(CLAUDE_IDLE_FIXTURE_PATH, "utf8");
    const panelKeyLog = join(root, "close-panel-keys.jsonl");
    const panelReplayConfig = join(root, "close-panel-replay.json");
    await writeFile(
      panelReplayConfig,
      JSON.stringify({
        logFile: panelKeyLog,
        steps: [
          { label: "panel-open-1", screen: panelScreen },
          { label: "idle-after-close-1", screen: idleScreen, expectKeys: ["esc"] },
          { label: "panel-open-2", screen: panelScreen, expectKeys: ["/", "c", "o", "n", "f", "i", "g", "enter"] },
          { label: "idle-after-close-2", screen: idleScreen, expectKeys: ["esc"] },
        ],
      }),
      "utf8",
    );

    const readPanelReplayEvents = async (): Promise<Array<{ type?: string; key?: string; label?: string }>> => {
      const raw = await readFile(panelKeyLog, "utf8").catch(() => "");
      const out: Array<{ type?: string; key?: string; label?: string }> = [];
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          out.push(JSON.parse(line) as { type?: string; key?: string; label?: string });
        } catch {
          // Ignore partial line during concurrent append.
        }
      }
      return out;
    };

    const createdPane = await call(muxPaneCreateRpc, { workspaceId: tmuxWorkspaceId });
    const panelPaneId = createdPane.terminalId;
    const rawPane = panelPaneId.slice("tmux:".length);
    const nodeLink = join(binDir, "node");
    await tmux(["resize-window", "-t", rawPane, "-x", "120", "-y", "40"]).catch(() => {});
    await tmux([
      "send-keys",
      "-t",
      rawPane,
      `sh -c 'printf "{\\"pid\\":%s,\\"sessionId\\":\\"${panelSessionId}\\"}\\n" "$$" > "${claudeSessionsDir}/$$.json"; exec "${nodeLink}" "${replayScriptBin}" "${panelReplayConfig}"'`,
      "Enter",
    ]);

    await waitFor(
      "close-panel PTY replay pane detected as idle claude in mux.overview",
      async () => {
        const overview = await call(muxOverviewRpc, {});
        const agents = overview.workspaces.flatMap((w) => w.tabs.flatMap((t) => t.agents));
        const match = agents.find(
          (a) => a.terminalId === panelPaneId && a.kind === "claude" && (a.status === "idle" || a.status === "done"),
        );
        return match ? true : undefined;
      },
      25_000,
    );

    const panelAgent = await client.createAgent({
      provider: "mux-claude",
      cwd: workDir,
      workspaceId: paseoWorkspaceId,
      title: "E2E Close Panel",
      providerOptions: { [MUX_BIND_OPTION]: { terminalId: panelPaneId, paneId: panelPaneId } },
    });
    const panelAgentId = panelAgent.id;

    // Open the bound chat in Paseo Web UI and stay on this exact tab for the full open -> close -> reopen -> close cycle.
    const wsRow = desktopPage.getByTestId("sidebar-project-workspace-list-scroll").getByText("work", { exact: true }).last();
    await wsRow.waitFor({ state: "visible", timeout: 15_000 });
    await wsRow.click();
    const panelTab = desktopPage.getByTestId(`workspace-tab-agent_${panelAgentId}`);
    await panelTab.waitFor({ state: "visible", timeout: 15_000 });
    await panelTab.click();
    await desktopPage
      .locator("[data-testid='plugin-composer-pill-paseo-mux-mux-home']:visible")
      .first()
      .waitFor({ state: "visible", timeout: 15_000 });

    const closePanelPill = desktopPage.locator("[data-testid='plugin-composer-pill-paseo-mux-mux-close-panel']:visible").first();

    // 1. Initial open terminal panel -> Close panel pill appears.
    await waitFor(
      "Close panel pill visible for initial open terminal panel",
      async () => {
        if ((await closePanelPill.count()) === 0) return undefined;
        // biome-ignore lint/performance/useDomNodeTextContent: Playwright Locator.innerText() reads visible rendered text.
        const label = (await closePanelPill.innerText()).trim();
        return label === "Close panel" ? label : undefined;
      },
      20_000,
    );

    // 2. Click Close panel -> guarded Esc closes the panel and hides the pill.
    await closePanelPill.click();
    await waitFor(
      "PTY replay received Esc and returned to idle after first Close panel click",
      async () => {
        const events = await readPanelReplayEvents();
        return events.some((e) => e.type === "frame" && e.label === "idle-after-close-1") ? events : undefined;
      },
      20_000,
    );
    const eventsAfterFirstClose = await readPanelReplayEvents();
    expect(eventsAfterFirstClose.filter((e) => e.type === "key").map((e) => e.key)).toEqual(["esc"]);
    await closePanelPill.waitFor({ state: "detached", timeout: 15_000 });
    await desktopPage.waitForTimeout(200);
    await desktopPage.screenshot({ path: shot("09a-close-panel-closed-1280.png") });

    // 3. Reopen the panel in the terminal WITHOUT switching chats -> Close panel pill MUST reappear (#532).
    expect(await panelTab.getAttribute("aria-selected")).toBe("true");
    await tmux(["send-keys", "-t", rawPane, "/config", "Enter"]);
    await waitFor(
      "PTY replay reopened /config panel (panel-open-2)",
      async () => {
        const events = await readPanelReplayEvents();
        return events.some((e) => e.type === "frame" && e.label === "panel-open-2") ? events : undefined;
      },
      15_000,
    );
    await waitFor(
      "Close panel pill reappears in the same chat after panel reopens (#532)",
      async () => {
        if ((await closePanelPill.count()) === 0) return undefined;
        // biome-ignore lint/performance/useDomNodeTextContent: Playwright Locator.innerText() reads visible rendered text.
        const label = (await closePanelPill.innerText()).trim();
        return label === "Close panel" ? label : undefined;
      },
      20_000,
    );
    expect(await panelTab.getAttribute("aria-selected")).toBe("true");
    await desktopPage.waitForTimeout(200);
    await desktopPage.screenshot({ path: shot("09b-close-panel-reopened-1280.png") });

    // 4. Click Close panel a second time -> sends a second Esc, closes the panel, and hides the pill again.
    // Close panel only sends Esc to an idle agent, and tmux reads the freshly redrawn panel as `working`
    // until a quiet sample; wait for idle as step 1 did, or the click is refused with nothing sent.
    await waitFor(
      "close-panel PTY replay pane idle again after the panel reopened",
      async () => {
        const overview = await call(muxOverviewRpc, {});
        const agents = overview.workspaces.flatMap((w) => w.tabs.flatMap((t) => t.agents));
        const match = agents.find(
          (a) => a.terminalId === panelPaneId && (a.status === "idle" || a.status === "done"),
        );
        return match ? true : undefined;
      },
      15_000,
    );
    await closePanelPill.click();
    await waitFor(
      "PTY replay received second Esc and returned to idle after second Close panel click",
      async () => {
        const events = await readPanelReplayEvents();
        return events.some((e) => e.type === "frame" && e.label === "idle-after-close-2") ? events : undefined;
      },
      20_000,
    );
    const eventsAfterSecondClose = await readPanelReplayEvents();
    expect(eventsAfterSecondClose.filter((e) => e.type === "key" && e.key === "esc")).toHaveLength(2);
    await closePanelPill.waitFor({ state: "detached", timeout: 15_000 });
  }, 90_000);

  it("logged zero uncaught page errors, browser console violations, or daemon/plugin runtime failures", async () => {
    browserLogs.assertClean();
    assertPluginLogsClean(await client.getPluginLogs(PLUGIN_ID));
    await assertDaemonLogClean({ paseoHome, daemonOutPath: daemonLog }, FRONTEND_DAEMON_LOG_GATE_OPTIONS);
    // Sanity-check every pane ID we set up was referenced.
    expect([agyPaneId, piPaneId, claudeTrustPaneId, shellPaneId].every((id) => id.startsWith("tmux:%"))).toBe(true);
  }, 30_000);

  it("shows Reconnecting… and disables pane close when the daemon drops, then auto-updates overview after daemon recovery", async () => {
    // Use an isolated BrowserContext so expected WebSocket disconnect logs during intentional daemon stop
    // stay separated from the main browser log gate above while still enforcing zero uncaught `pageerror`s.
    const reconnectContext = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
    const pageErrors: string[] = [];
    let createdDuringOutageRawPane: string | null = null;
    try {
      const page = await reconnectContext.newPage();
      page.on("pageerror", (err) => pageErrors.push(err.message));
      await page.route("**:6767/**", (route) => route.abort("blockedbyclient"));
      await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await approvePluginIfPrompted(page);
      await openMuxOverview(page, "e2e-ws");

      const statusBtn = page.locator("[aria-label^='Backends:']:visible").first();
      await statusBtn.waitFor({ state: "visible", timeout: 15_000 });
      await waitFor(
        "initial healthy Backends status before daemon disconnect",
        async () => {
          const label = (await statusBtn.getAttribute("aria-label")) ?? "";
          return label.includes("tmux") && !label.includes("Reconnecting") ? label : undefined;
        },
        15_000,
      );

      // 1. Stop the Paseo daemon while the browser stays open on the Mux overview.
      await client.close().catch(() => {});
      const prevPgid = daemon?.pid;
      if (prevPgid && groupAlive(prevPgid)) {
        process.kill(-prevPgid, "SIGTERM");
        await waitFor("paseo daemon stopped", () => (!groupAlive(prevPgid) ? true : undefined), 15_000);
      }

      // 2. Past the 1.5s anti-flicker grace window, the header MUST show Reconnecting… (or stale) and disable Close pane inside Details.
      await waitFor(
        "overview header showing Reconnecting… / stale after daemon disconnect",
        async () => {
          const label = (await statusBtn.getAttribute("aria-label")) ?? "";
          return label.includes("Reconnecting…") || label.includes("May be stale") ? label : undefined;
        },
        20_000,
      );

      // Opening Details (`More for ...`) MUST still work while reconnecting, with Close pane disabled and reason shown.
      const moreBtn = page.locator("button[aria-label^='More for ']:visible, [role='button'][aria-label^='More for ']:visible").first();
      await moreBtn.waitFor({ state: "visible", timeout: 10_000 });
      await moreBtn.click();
      const stalePaneDialog = page.locator("[role='dialog']:visible").first();
      await stalePaneDialog.waitFor({ state: "visible", timeout: 10_000 });
      const closePaneBtn = stalePaneDialog.locator("button, [role='button']").filter({ hasText: /^Close pane$/ }).first();
      await closePaneBtn.waitFor({ state: "visible", timeout: 10_000 });
      expect(
        await closePaneBtn.evaluate((el) => el.getAttribute("aria-disabled") === "true" || (el as HTMLButtonElement).disabled === true),
      ).toBe(true);
      await page.keyboard.press("Escape");
      await stalePaneDialog.waitFor({ state: "detached", timeout: 10_000 });

      // 3. Create a brand-new tmux pane while the daemon is offline so recovery MUST fetch live state.
      const { stdout: newPaneOut } = await tmux([
        "new-window",
        "-t",
        "e2e-ws",
        "-c",
        workDir,
        "-P",
        "-F",
        "#{pane_id}",
      ]);
      createdDuringOutageRawPane = newPaneOut.trim();
      expect(createdDuringOutageRawPane).toMatch(/^%\d+$/);
      await tmux(["select-pane", "-t", createdDuringOutageRawPane, "-T", "PostReconnectPane"]);

      // 4. Restart the Paseo daemon on the exact same PASEO_HOME & port.
      const out = openSync(daemonLog, "a");
      daemon = spawn(PASEO_BIN, ["daemon", "run", "--home", paseoHome], {
        env,
        cwd: root,
        stdio: ["ignore", out, out],
        detached: true,
      });
      closeSync(out);

      await waitFor(
        "restarted daemon HTTP Web UI",
        async () => {
          const response = await fetch(origin, { signal: AbortSignal.timeout(1_000) });
          return response.ok ? true : undefined;
        },
        60_000,
      );

      client = createHostClient(`ws://127.0.0.1:${port}`, { clientId: "paseo-mux-frontend-e2e-reconnected", clientType: "cli" });
      await waitFor("reconnected daemon WebSocket client", async () => {
        await client.connect();
        return true;
      }, 30_000);

      // 5. Without clicking Refresh, the overview MUST recover to healthy status and show the pane created during the outage.
      await waitFor(
        "overview recovered from Reconnecting… and displays pane created during outage",
        async () => {
          const label = (await statusBtn.getAttribute("aria-label")) ?? "";
          if (label.includes("Reconnecting") || label.includes("May be stale")) return undefined;
          const text = await readPageText(page);
          return text.includes("PostReconnectPane") ? { label, text } : undefined;
        },
        30_000,
      );

      expect(pageErrors).toEqual([]);
    } finally {
      if (createdDuringOutageRawPane) {
        await tmux(["kill-pane", "-t", createdDuringOutageRawPane]).catch(() => {});
      }
      await reconnectContext.close().catch(() => {});
    }
  }, 120_000);
});
