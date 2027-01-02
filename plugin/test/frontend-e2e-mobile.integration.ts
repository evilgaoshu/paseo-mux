/**
 * Mobile viewport (`iPhone 15 Pro` 393×852, `Pixel 7` 412×915, touch-enabled) and
 * Desktop (`1440×900`) + Mobile (`393×852`) dual-context concurrent sync E2E gate (Issue #192).
 *
 * Hard constraints:
 * - Zero LLM tokens (uses deterministic `fake-claude.cjs`, real-PTY `tui-replay-pty.mjs` with
 *   recorded `trust-prompt-allow` frames, and POSIX process stubs).
 * - Strict isolation: never touches `~/.paseo`, `:6767`, user's tmux/herdr-core/Rex servers, or user agent configs.
 * - Gating assertions rely strictly on deterministic DOM state, `boundingBox()` geometry, hit-testing,
 *   WebSocket RPC traffic, and live tmux/fake-claude state; screenshots are review artifacts only.
 * - Skips cleanly locally when `paseo`, `tmux`, `herdr-core`, or Chromium is absent, unless `PASEO_MUX_E2E_REQUIRED=1`
 *   (CI), which turns any missing prerequisite into an explicit failure.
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
import { muxPendingSteersRpc } from "../shared/pending-steers.js";
import { muxOverviewRpc, muxPaneCreateRpc, muxPaneSeenRpc, muxWorkspaceCreateRpc, type MuxOverview } from "../shared/rpc.js";
import { encodeClaudeCwd } from "../server/harness/claude/paths.js";
import { UPSTREAM_BASELINES } from "../server/compat.js";
import { loadRecordedTuiSequence, TUI_REPLAY_PTY_SCRIPT } from "./support/tui-replay.js";
import {
  assertDaemonLogClean,
  assertPluginLogsClean,
  auditDaemonLogFiles,
  type BrowserLogCollector,
  createBrowserLogCollector,
  formatLogViolations,
} from "./support/e2e-log-gate.js";
import {
  writeIsolatedDaemonConfig,
  writeRexUnreachableStub,
  writeUnavailableAgentCliStubs,
} from "./support/e2e-sandbox.js";
import { reachLastOption, sheetFooter } from "./e2e-frontend/new-sheet.js";

const execFileAsync = promisify(execFile);

type DaemonClient = ReturnType<typeof createHostClient>;

const PLUGIN_ID = "paseo-mux";
const SETTINGS_ID = "mux-connection";
const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_CLAUDE_SRC = join(PLUGIN_DIR, "test", "support", "fake-claude.cjs");
const SCREENSHOT_DIR = resolve(
  process.env.PASEO_MUX_E2E_SCREENSHOT_DIR?.trim() || join(PLUGIN_DIR, "test-results", "e2e-frontend-screenshots"),
);
const PINNED_PASEO_VERSION = process.env.PASEO_MUX_E2E_PASEO_VERSION?.trim() || UPSTREAM_BASELINES.paseo.version;
const PASEO_BIN = process.env.PASEO_MUX_E2E_PASEO_BIN?.trim() || "paseo";
const STRICT_VERSION = process.env.PASEO_MUX_E2E_STRICT_VERSION === "1";
const REQUIRED = process.env.PASEO_MUX_E2E_REQUIRED === "1";

interface MobileDeviceProfile {
  readonly id: "iphone15pro" | "pixel7";
  readonly name: string;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly deviceScaleFactor: number;
  readonly isMobile: true;
  readonly hasTouch: true;
}

const IPHONE_15_PRO: MobileDeviceProfile = {
  id: "iphone15pro",
  name: "iPhone 15 Pro",
  viewport: { width: 393, height: 852 },
  deviceScaleFactor: 3,
  isMobile: true,
  hasTouch: true,
};

const PIXEL_7: MobileDeviceProfile = {
  id: "pixel7",
  name: "Pixel 7",
  viewport: { width: 412, height: 915 },
  deviceScaleFactor: 2,
  isMobile: true,
  hasTouch: true,
};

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

/** True when exactly one settled DecisionRow reads "approved in Paseo via screen", on screen and to a screen reader. */
async function hasApprovedViaScreenRow(page: Page): Promise<boolean> {
  return await page.evaluate<boolean>(
    `(() => {
      const rows = [...document.querySelectorAll("[aria-label^='Approved in Paseo via screen']")];
      if (rows.length !== 1) return false;
      const lines = rows[0].innerText.split("\\n").map((line) => line.trim());
      return lines.includes("Approved") && lines.includes("Claude Code · via screen");
    })()`,
  );
}

interface WsRpcCounter {
  readonly count: (rpcName: string) => number;
  readonly matching: (rpcName: string) => string[];
  /** Newest overview snapshots pushed to this page (oldest first), reduced to each agent pane's status and unseen flag. */
  readonly overviewPushes: () => readonly OverviewPushSummary[];
}

interface OverviewPushSummary {
  readonly at: string;
  readonly panes: readonly string[];
}

const MAX_OVERVIEW_PUSH_SUMMARIES = 12;

function summarizeOverviewPanes(overview: Pick<MuxOverview, "workspaces">): string[] {
  return overview.workspaces
    .flatMap((w) => w.tabs.flatMap((t) => t.agents))
    .filter((a) => !a.plain)
    .map((a) => `${a.terminalId} ${a.kind} ${a.status}${a.finishedUnseen ? " UNSEEN" : ""}`);
}

/** Finds the overview snapshot inside a received `plugin.rpc.event` frame, wherever the host nests it. */
function findPushedOverview(value: unknown, depth = 0): MuxOverview | null {
  if (!value || typeof value !== "object" || depth > 6) return null;
  if ("connection" in value && "workspaces" in value && Array.isArray(value.workspaces)) return value as MuxOverview;
  for (const child of Object.values(value)) {
    const found = findPushedOverview(child, depth + 1);
    if (found) return found;
  }
  return null;
}

async function preparePage(
  context: BrowserContext,
  origin: string,
  browserLogs: BrowserLogCollector,
  pageLabel: string,
): Promise<{ page: Page; wsCounter: WsRpcCounter }> {
  const page = await context.newPage();
  const sentFrames: string[] = [];
  const overviewPushes: OverviewPushSummary[] = [];
  browserLogs.attachPage(page, pageLabel);
  page.on("websocket", (ws) => {
    ws.on("framesent", (frame) => {
      if (typeof frame.payload === "string") {
        sentFrames.push(frame.payload);
      }
    });
    ws.on("framereceived", (frame) => {
      if (typeof frame.payload !== "string" || !frame.payload.includes("plugin.rpc.event")) return;
      try {
        const overview = findPushedOverview(JSON.parse(frame.payload));
        if (!overview) return;
        overviewPushes.push({ at: new Date().toISOString(), panes: summarizeOverviewPanes(overview) });
        if (overviewPushes.length > MAX_OVERVIEW_PUSH_SUMMARIES) overviewPushes.shift();
      } catch {
        // Diagnostics only: an unparsable frame must never fail the test.
      }
    });
  });
  // Hard guardrail: block any attempt to reach a developer's default Paseo daemon on :6767.
  await page.route(/:(6767)\b/, (route) => route.abort());
  await page.routeWebSocket(/:(6767)\b/, async (ws) => {
    await ws.close({ code: 1008, reason: "Blocked connection to :6767 during frontend E2E." });
  });
  await page.addInitScript(() => {
    const storage = (
      globalThis as unknown as {
        localStorage?: { getItem(k: string): string | null; setItem(k: string, v: string): void };
      }
    ).localStorage;
    if (storage && !storage.getItem("@paseo:onboarding")) {
      storage.setItem("@paseo:onboarding", JSON.stringify({ completedAt: new Date(0).toISOString() }));
    }
  });
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  return {
    page,
    wsCounter: {
      count: (rpcName: string) => sentFrames.filter((payload) => payload.includes(rpcName)).length,
      matching: (rpcName: string) => sentFrames.filter((payload) => payload.includes(rpcName)),
      overviewPushes: () => overviewPushes,
    },
  };
}

async function approvePluginIfPrompted(page: Page): Promise<boolean> {
  const approvalSheet = page.getByTestId("plugin-execution-approval");
  const visible = await approvalSheet
    .waitFor({ state: "visible", timeout: 10_000 })
    .then(() => true)
    .catch(() => false);
  if (!visible) return false;
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  await approvalSheet.waitFor({ state: "detached", timeout: 15_000 });
  return true;
}

async function openMuxOverview(page: Page, expectedWorkspaceLabel: string): Promise<void> {
  const muxSidebar = page.getByTestId("plugin-sidebar-paseo-mux-mux-agents");
  const isNarrow = (page.viewportSize()?.width ?? 1280) < 768;
  if (!(await muxSidebar.isVisible().catch(() => false))) {
    const menuBtn = page.getByTestId("menu-button");
    await menuBtn.waitFor({ state: "visible", timeout: 15_000 });
    await menuBtn.click();
    await muxSidebar.waitFor({ state: "visible", timeout: 15_000 });
  }
  await muxSidebar.click();
  if (isNarrow) {
    const drawerClose = page.locator("button[aria-label='Close'], [role='button'][aria-label='Close']").first();
    await page.waitForTimeout(350);
    if (await drawerClose.isVisible().catch(() => false)) {
      const box = await drawerClose.boundingBox();
      if (box && box.y < 100 && box.x < 250) {
        await drawerClose.click().catch(() => {});
        await page.waitForTimeout(250);
      }
    }
  }
  await page.getByText(expectedWorkspaceLabel, { exact: false }).first().waitFor({ state: "visible", timeout: 20_000 });
}

async function dismissMobileSheet(page: Page, detachedText: string): Promise<void> {
  const closeBtn = page.locator("button[aria-label='Close'], [role='button'][aria-label='Close']").last();
  const dismissBackdrop = page.locator("[aria-label='Dismiss']").last();
  if (await closeBtn.isVisible().catch(() => false)) {
    await closeBtn.tap();
  } else if (await dismissBackdrop.isVisible().catch(() => false)) {
    await dismissBackdrop.click({ position: { x: 20, y: 120 }, force: true });
  } else {
    // MenuSurface bottom sheets (such as composer pill popovers) dismiss by tapping the dimmed top backdrop.
    await page.touchscreen.tap(20, 120);
  }
  await page.getByText(detachedText, { exact: false }).first().waitFor({ state: "detached", timeout: 10_000 });
  await page.waitForTimeout(200);
}

interface OverviewGeometryReport {
  viewportWidth: number;
  viewportHeight: number;
  docScrollWidth: number;
  tablistLabels: string[];
  clippedTabs: Array<{ label: string; left: number; right: number }>;
  clippedButtons: Array<{ label: string; left: number; right: number; width: number }>;
  needsYouBanner: { left: number; right: number; top: number; bottom: number } | null;
}

async function inspectMobileOverviewGeometry(page: Page): Promise<OverviewGeometryReport> {
  return await page.evaluate<OverviewGeometryReport>(`(() => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const tablists = [...document.querySelectorAll("[role='tablist']")];
    const tablistLabels = tablists.map((el) => el.getAttribute("aria-label") || "");
    const clippedTabs = [];
    for (const tab of document.querySelectorAll("[role='tablist'] [role='tab']")) {
      const r = tab.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      let scroller = tab.parentElement;
      while (scroller && scroller !== document.body) {
        const ox = getComputedStyle(scroller).overflowX;
        if (ox === "auto" || ox === "scroll") break;
        scroller = scroller.parentElement;
      }
      if (scroller && scroller !== document.body) {
        const sr = scroller.getBoundingClientRect();
        if (sr.left < -1 || sr.right > vw + 1 || r.width > sr.width + 1) {
          clippedTabs.push({ label: (tab.innerText || "").trim(), left: Math.round(r.left), right: Math.round(r.right) });
        }
      } else if (r.left < -1 || r.right > vw + 1) {
        clippedTabs.push({ label: (tab.innerText || "").trim(), left: Math.round(r.left), right: Math.round(r.right) });
      }
    }
    const clippedButtons = [];
    for (const btn of document.querySelectorAll("button, [role='button']")) {
      const r = btn.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      // Ignore off-screen sidebar drawer controls positioned at negative X when closed.
      if (r.right <= 0) continue;
      const label = (btn.getAttribute("aria-label") || btn.innerText || "").replace(/\\s+/g, " ").trim();
      if (!label) continue;
      if (r.left < -1 || r.right > vw + 1) {
        clippedButtons.push({
          label,
          left: Math.round(r.left),
          right: Math.round(r.right),
          width: Math.round(r.width),
        });
      }
    }
    const bannerTitle = [...document.querySelectorAll("div, span")].find(
      (el) => el.childElementCount === 0 && /agent(s)? needs? you/i.test((el.innerText || "").trim()),
    );
    let needsYouBanner = null;
    if (bannerTitle) {
      let cur = bannerTitle.parentElement;
      while (cur && cur !== document.body) {
        const r = cur.getBoundingClientRect();
        if (r.width >= vw * 0.7 && r.height >= 40 && r.height <= 260) {
          needsYouBanner = {
            left: Math.round(r.left),
            right: Math.round(r.right),
            top: Math.round(r.top),
            bottom: Math.round(r.bottom),
          };
          break;
        }
        cur = cur.parentElement;
      }
    }
    return {
      viewportWidth: vw,
      viewportHeight: vh,
      docScrollWidth: document.documentElement.scrollWidth,
      tablistLabels,
      clippedTabs,
      clippedButtons,
      needsYouBanner,
    };
  })()`);
}

interface HitTestBox {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
  readonly hittable: boolean;
  readonly scrollWidth: number;
  readonly clientWidth: number;
  readonly textScrollWidth: number;
  readonly textClientWidth: number;
}

/**
 * Scrolls the nearest scrollable ancestor (or element itself) so a button matching `textPattern` is brought into view,
 * then returns its viewport bounding box, overflow metrics, and whether `document.elementFromPoint(cx, cy)` hits the button.
 */
async function scrollAndMeasureButton(page: Page, exactOrSubstringText: string): Promise<HitTestBox | null> {
  return await page.evaluate<HitTestBox | null>(`(() => {
    const needle = ${JSON.stringify(exactOrSubstringText)};
    const candidates = [...document.querySelectorAll("button, [role='button'], [tabindex='0']")].filter((el) => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      const text = (el.innerText || el.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim();
      return text.includes(needle);
    });
    const target = candidates[candidates.length - 1];
    if (!target) return null;
    target.scrollIntoView({ block: "center", inline: "nearest" });
    const r = target.getBoundingClientRect();
    const cx = Math.round(r.left + r.width / 2);
    const cy = Math.round(r.top + r.height / 2);
    const hit = document.elementFromPoint(cx, cy);
    const hittable = Boolean(hit && (hit === target || target.contains(hit) || hit.contains(target)));
    const labelLeaf =
      [...target.querySelectorAll("*")].find(
        (el) =>
          el.childElementCount === 0 &&
          el.clientWidth > 0 &&
          (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim().includes(needle),
      ) || target;
    return {
      left: Math.round(r.left),
      right: Math.round(r.right),
      top: Math.round(r.top),
      bottom: Math.round(r.bottom),
      width: Math.round(r.width),
      height: Math.round(r.height),
      hittable,
      scrollWidth: Math.round(target.scrollWidth),
      clientWidth: Math.round(target.clientWidth),
      textScrollWidth: Math.round(labelLeaf.scrollWidth),
      textClientWidth: Math.round(labelLeaf.clientWidth),
    };
  })()`);
}

interface FakeClaudeEvent {
  ts: string;
  pid: number;
  sessionId: string;
  event: string;
  text?: string;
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

interface ReplayLogEvent {
  ts: number;
  type: string;
  key?: string;
  stepIndex?: number;
  label?: string;
}

async function readReplayLog(logPath: string): Promise<ReplayLogEvent[]> {
  if (!existsSync(logPath)) return [];
  const raw = await readFile(logPath, "utf8").catch(() => "");
  const out: ReplayLogEvent[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as ReplayLogEvent);
    } catch {
      // Ignore partial line.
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

describe.skipIf(!runnable)("Mobile viewports (iPhone 15 Pro + Pixel 7) & Desktop/Mobile dual-context sync E2E (Issue #192)", () => {
  let root: string;
  let paseoHome: string;
  let workDir: string;
  let resumeDir: string;
  let hcWorkDir: string;
  let binDir: string;
  let eventLogPath: string;
  let gateDir: string;
  let approvalKeyLog: string;
  let daemonLog: string;
  let env: NodeJS.ProcessEnv;
  let port: number;
  let origin: string;
  let daemon: ChildProcess | undefined;
  let client: DaemonClient;
  let browser: Browser | undefined;
  const browserLogs = createBrowserLogCollector();
  const trackedHcPids = new Set<number>();

  let tmuxWorkspaceId: string;
  let fakeClaudePaneId: string;
  let approvalPaneId: string;
  let piPaneId: string;
  let fakeClaudeAgentId: string;
  let approvalAgentId: string;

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

  async function verifyMobileViewportSuite(profile: MobileDeviceProfile, opts: {
    checkTouchAndRefresh: boolean;
    overviewShot: string;
    approvalShot: string;
    sheetShots?: { backends: string; newSheet: string; paneSheet: string; queued: string; backend: string };
  }): Promise<void> {
    const { width, height } = profile.viewport;
    const context = await browser!.newContext({
      viewport: profile.viewport,
      deviceScaleFactor: profile.deviceScaleFactor,
      isMobile: profile.isMobile,
      hasTouch: profile.hasTouch,
    });
    try {
      const { page, wsCounter } = await preparePage(context, origin, browserLogs, profile.name);
      await approvePluginIfPrompted(page);
      await openMuxOverview(page, "mob-ws");
      // Wait for both tmux and herdr-core workspaces + Needs you banner to settle.
      await page.getByText("1 agent needs you", { exact: false }).first().waitFor({ state: "visible", timeout: 20_000 });
      await page.locator("[aria-label='Filter panes']").first().waitFor({ state: "visible", timeout: 15_000 });
      await page.waitForTimeout(250);
      await page.screenshot({ path: shot(opts.overviewShot) });

      // 1. Overview geometry: Needs you banner, single-row Status filter chip row + FilterSheet, zero horizontal overflow, unclipped buttons.
      const geom = await inspectMobileOverviewGeometry(page);
      expect(geom.viewportWidth, `${profile.name} viewportWidth`).toBe(width);
      expect(geom.docScrollWidth, `${profile.name} overview horizontal overflow`).toBeLessThanOrEqual(width);
      expect(geom.tablistLabels, `${profile.name} filter rows`).toEqual(["Status"]);
      expect(geom.clippedTabs, `${profile.name} clipped filter chips`).toEqual([]);
      expect(geom.clippedButtons, `${profile.name} clipped overview buttons`).toEqual([]);
      expect(geom.needsYouBanner, `${profile.name} Needs you banner`).not.toBeNull();
      expect(geom.needsYouBanner!.left).toBeGreaterThanOrEqual(0);
      expect(geom.needsYouBanner!.right).toBeLessThanOrEqual(width + 1);
      expect(geom.needsYouBanner!.top).toBeGreaterThanOrEqual(0);
      expect(geom.needsYouBanner!.bottom).toBeLessThanOrEqual(height);

      // 1b. FilterSheet opens cleanly on mobile and renders Host + Backend filters without horizontal overflow.
      await page.locator("[aria-label='Filter panes']").first().tap();
      await page.getByRole("tablist", { name: "Backend" }).waitFor({ state: "visible", timeout: 10_000 });
      await page.waitForTimeout(200);
      expect(await page.evaluate<number>("document.documentElement.scrollWidth")).toBeLessThanOrEqual(width);
      await page.locator("button, [role='button']").filter({ hasText: /^Done$/ }).last().tap();
      await page.getByRole("tablist", { name: "Backend" }).waitFor({ state: "detached", timeout: 10_000 });

      // 1c. Mobile defaults to Status grouping with Idle collapsed by default; tapping Idle expands its rows.
      const mobileSortTrigger = page.locator("[aria-label='Sort and group: Status, Needs you first']").first();
      await mobileSortTrigger.waitFor({ state: "visible", timeout: 10_000 });
      const idleToggle = page
        .locator("button[aria-label^='Idle,'], [role='button'][aria-label^='Idle,']")
        .first();
      await idleToggle.waitFor({ state: "visible", timeout: 10_000 });
      expect(await idleToggle.getAttribute("aria-expanded"), `${profile.name} Idle collapsed by default`).toBe("false");
      const piRowBeforeExpand = page.locator(
        "button[aria-label*=', Pi,'], [role='button'][aria-label*=', Pi,'], button[aria-label^='Pi,'], [role='button'][aria-label^='Pi,']",
      );
      expect(await piRowBeforeExpand.count(), `${profile.name} Idle rows hidden while collapsed`).toBe(0);
      await idleToggle.scrollIntoViewIfNeeded();
      await idleToggle.tap();
      await waitFor(
        `${profile.name} Idle section expanded on tap`,
        async () => ((await idleToggle.getAttribute("aria-expanded")) === "true" ? true : undefined),
        10_000,
      );

      // 2. Touch interaction + explicit Refresh RPC check (on iPhone 15 Pro).
      // Note on React Native Web RefreshControl: Paseo's Expo Web bundle uses `react-native-web`'s `RefreshControl`,
      // which strips `onRefresh`/`refreshing` and renders a plain `<View>` (native iOS UIRefreshControl / Android
      // SwipeRefreshLayout only exist in native builds; RN-level `RefreshControl.props.onRefresh` wiring is covered by
      // `test/client-overview.test.ts`). Here we verify real touch-drag scrolling on the FlatList plus tapping the
      // mobile `Refresh` toolbar button dispatches a fresh `mux.overview` WebSocket RPC and reflects live backend state.
      if (opts.checkTouchAndRefresh) {
        // Touch gesture on neutral Overview FlatList margin must not error, trigger navigation, or cause horizontal overflow.
        await page.touchscreen.tap(8, Math.round(height / 2)).catch(() => {});
        await page.evaluate(`(() => {
          const scroller = [...document.querySelectorAll("div")].find((el) => {
            const st = getComputedStyle(el);
            return (st.overflowY === "auto" || st.overflowY === "scroll") && el.scrollHeight > el.clientHeight;
          });
          if (scroller) {
            scroller.scrollTop = 120;
            scroller.scrollTop = 0;
          }
        })()`);
        expect(await page.evaluate<number>("document.documentElement.scrollWidth")).toBeLessThanOrEqual(width);

        // Create a transient tmux pane, tap the mobile Refresh button, and assert a fresh `mux.overview` WS RPC fires
        // AND the Overview Terminals count increments immediately.
        const tempPane = await call(muxPaneCreateRpc, { workspaceId: tmuxWorkspaceId });
        try {
          const overviewCallsBefore = wsCounter.count("mux.overview");
          const refreshBtn = page.locator("button[aria-label='Refresh'], [role='button'][aria-label='Refresh']").first();
          await refreshBtn.waitFor({ state: "visible", timeout: 10_000 });
          await refreshBtn.tap();
          await waitFor(
            `${profile.name} Refresh tap to dispatch a fresh mux.overview WS RPC`,
            () => (wsCounter.count("mux.overview") > overviewCallsBefore ? true : undefined),
            10_000,
          );
          await waitFor(
            `${profile.name} Overview to reflect newly created transient pane (Terminals 2)`,
            async () => {
              const text = await readPageText(page);
              return /Terminals\s*2/.test(text) ? true : undefined;
            },
            10_000,
          );
        } finally {
          await tmux(["kill-pane", "-t", tempPane.terminalId.slice("tmux:".length)]).catch(() => {});
          // Refresh back to clean count so subsequent assertions see deterministic panes.
          const refreshBtn = page.locator("button[aria-label='Refresh'], [role='button'][aria-label='Refresh']").first();
          if (await refreshBtn.isVisible().catch(() => false)) {
            await refreshBtn.tap().catch(() => {});
            await waitFor(
              `${profile.name} Overview Terminals count restored to 1`,
              async () => {
                const text = await readPageText(page);
                return /Terminals\s*1\b/.test(text) ? true : undefined;
              },
              10_000,
            ).catch(() => {});
          }
        }
      }

      // 3. BackendsSheet fits cleanly on small screen and is dismissible.
      const backendsTrigger = page.locator("button[aria-label^='Backends:'], [role='button'][aria-label^='Backends:']").first();
      await backendsTrigger.waitFor({ state: "visible", timeout: 10_000 });
      await backendsTrigger.tap();
      await page.getByText("Settings → Plugins → Mux", { exact: false }).first().waitFor({ state: "visible", timeout: 10_000 });
      await page.waitForTimeout(250);
      expect(await page.evaluate<number>("document.documentElement.scrollWidth")).toBeLessThanOrEqual(width);
      const backendsText = await readPageText(page);
      expect(backendsText).toContain("Connected");
      expect(backendsText).toContain("herdr-core");
      expect(backendsText).toContain("tmux");
      if (opts.sheetShots) {
        await page.screenshot({ path: shot(opts.sheetShots.backends) });
      }
      await dismissMobileSheet(page, "Settings → Plugins → Mux");

      // 4. NewSheet: fits horizontally, keeps the submit button pinned in the viewport, and scrolls to the last option.
      const newBtn = page.locator("button, [role='button']").filter({ hasText: /^\+\s*New$/ }).first();
      await newBtn.waitFor({ state: "visible", timeout: 10_000 });
      await newBtn.tap();
      await page.getByText("New folder…", { exact: true }).first().waitFor({ state: "visible", timeout: 10_000 });
      // Pick existing workspace `mob-ws` so Run + In + every option row render (tallest layout).
      const wsChip = page.locator("[role='radiogroup'] [role='radio']").filter({ hasText: /mob-ws/ }).last();
      await wsChip.waitFor({ state: "visible", timeout: 10_000 });
      await wsChip.tap();
      await page.waitForTimeout(250);
      // The button is pinned: inside the viewport as the sheet stands, before anything scrolls it.
      const newSubmit = await sheetFooter(page);
      expect(newSubmit, `${profile.name} NewSheet pinned submit button`).not.toBeNull();
      expect(newSubmit!.summary).toBe("New tab in mob-ws · tmux");
      expect(newSubmit!.left).toBeGreaterThanOrEqual(0);
      expect(newSubmit!.right).toBeLessThanOrEqual(width + 1);
      expect(newSubmit!.top).toBeGreaterThanOrEqual(0);
      expect(newSubmit!.bottom).toBeLessThanOrEqual(height);
      expect(newSubmit!.height, `${profile.name} submit touch target`).toBeGreaterThanOrEqual(44);
      expect(newSubmit!.hittable, `${profile.name} NewSheet submit button must be clickable/unoccluded`).toBe(true);
      expect(await reachLastOption(page), `${profile.name} NewSheet last option reachable above the footer`).toBe(true);
      expect(await page.evaluate<number>("document.documentElement.scrollWidth")).toBeLessThanOrEqual(width);
      if (opts.sheetShots) {
        await page.screenshot({ path: shot(opts.sheetShots.newSheet) });
      }

      // 4b. Session: opens under its row, fits the screen, and a tapped session becomes the primary action.
      const folderChip = page.locator("[role='radiogroup'] [role='radio']").filter({ hasText: "New folder…" }).first();
      await folderChip.scrollIntoViewIfNeeded();
      await folderChip.tap();
      await page.locator("input[aria-label='Folder']").first().fill(resumeDir);
      const claudeChip = page.locator("button, [role='button']").filter({ hasText: /^Claude Code$/ }).first();
      await claudeChip.scrollIntoViewIfNeeded();
      await claudeChip.tap();
      const resumeRow = page.locator("[role='button'][aria-label^='Session, '], button[aria-label^='Session, ']").first();
      await resumeRow.scrollIntoViewIfNeeded();
      await resumeRow.tap();
      const savedRow = page.locator("[role='radio'][aria-label^='Fix the flaky login test']").first();
      await savedRow.waitFor({ state: "visible", timeout: 10_000 }).catch(async () => {
        await page.screenshot({ path: shot(`17-resume-list-${width}-missing.png`) });
        throw new Error(`saved session is not offered:\n${await readPageText(page)}`);
      });
      await savedRow.scrollIntoViewIfNeeded();
      await page.waitForTimeout(250);
      const savedBox = await savedRow.boundingBox();
      expect(savedBox!.x).toBeGreaterThanOrEqual(0);
      expect(savedBox!.x + savedBox!.width).toBeLessThanOrEqual(width + 1);
      expect(savedBox!.height, `${profile.name} saved session row touch target`).toBeGreaterThanOrEqual(40);
      expect(await page.evaluate<number>("document.documentElement.scrollWidth")).toBeLessThanOrEqual(width);
      await page.screenshot({ path: shot(`17-resume-list-${width}.png`) });
      await savedRow.tap();
      const resumeSubmit = await sheetFooter(page);
      expect(resumeSubmit?.label, `${profile.name} resume submit button`).toBe("Resume Claude Code");
      expect(resumeSubmit!.bottom).toBeLessThanOrEqual(height);
      expect(resumeSubmit!.right).toBeLessThanOrEqual(width + 1);
      expect(resumeSubmit!.hittable, `${profile.name} resume submit button must be clickable/unoccluded`).toBe(true);
      await page.screenshot({ path: shot(`18-resume-picked-${width}.png`) });
      await dismissMobileSheet(page, "New folder…");

      // 5. PaneSheet + in-sheet Close confirmation (close confirmation lives inside `PaneSheet` on both compact and wide layouts).
      const piRow = page
        .locator(
          "button[aria-label*=', Pi,'], [role='button'][aria-label*=', Pi,'], button[aria-label^='Pi,'], [role='button'][aria-label^='Pi,']",
        )
        .first();
      await piRow.waitFor({ state: "visible", timeout: 15_000 });
      await piRow.scrollIntoViewIfNeeded();
      const piBox = await piRow.boundingBox();
      expect(piBox).not.toBeNull();
      const piCenterY = piBox!.y + piBox!.height / 2;
      const moreButtons = page.locator("button[aria-label^='More for '], [role='button'][aria-label^='More for ']");
      const moreCount = await moreButtons.count();
      let tappedPiMore = false;
      for (let i = 0; i < moreCount; i++) {
        const candidate = moreButtons.nth(i);
        const box = await candidate.boundingBox();
        if (box && Math.abs((box.y + box.height / 2) - piCenterY) < 40) {
          await candidate.tap();
          tappedPiMore = true;
          break;
        }
      }
      expect(tappedPiMore, `${profile.name} found Pi More button`).toBe(true);
      await page.getByText("Open in terminal", { exact: true }).waitFor({ state: "visible", timeout: 10_000 });
      await page.waitForTimeout(250);
      expect(await page.evaluate<number>("document.documentElement.scrollWidth")).toBeLessThanOrEqual(width);

      // Scroll to Close pane inside PaneSheet, tap it, verify inline Close confirmation fits & Cancel is clickable.
      // The sheet is still sliding up when its content first shows; measure once the button has stopped moving.
      const closePaneBtn = page.locator("button, [role='button']").filter({ hasText: /^Close pane$/ }).last();
      await (await closePaneBtn.elementHandle())!.waitForElementState("stable");
      const closePaneBtnBox = await scrollAndMeasureButton(page, "Close pane");
      expect(closePaneBtnBox, `${profile.name} PaneSheet Close pane button`).not.toBeNull();
      expect(closePaneBtnBox!.bottom).toBeLessThanOrEqual(height);
      expect(closePaneBtnBox!.hittable).toBe(true);
      await closePaneBtn.tap();
      const closeTitle = page.getByText(/^Close .+\?$/).last();
      await closeTitle.waitFor({ state: "visible", timeout: 10_000 });
      const confirmCloseBox = await scrollAndMeasureButton(page, "Cancel");
      expect(confirmCloseBox, `${profile.name} PaneSheet inline Close confirmation Cancel button`).not.toBeNull();
      expect(confirmCloseBox!.left).toBeGreaterThanOrEqual(0);
      expect(confirmCloseBox!.right).toBeLessThanOrEqual(width + 1);
      expect(confirmCloseBox!.top).toBeGreaterThanOrEqual(0);
      expect(confirmCloseBox!.bottom).toBeLessThanOrEqual(height);
      expect(confirmCloseBox!.hittable).toBe(true);
      if (opts.sheetShots) {
        await page.screenshot({ path: shot(opts.sheetShots.paneSheet) });
      }
      await page.locator("button, [role='button']").filter({ hasText: /^Cancel$/ }).last().tap();
      await closeTitle.waitFor({ state: "detached", timeout: 10_000 });
      await dismissMobileSheet(page, "Open in terminal");

      // 6. Chat page approval card (`[Trust folder]` / `[Deny]`) + Composer `Mux` pill on narrow viewport.
      // 1-blocked banner renders a single "Open" button (no Show/Next) for one-tap navigation to the blocked agent.
      expect(
        await page.locator("button, [role='button']").filter({ hasText: /^(Show|Next)$/ }).count(),
        `${profile.name} 1-blocked banner omits Show/Next`,
      ).toBe(0);
      const openBlockedBtn = page.locator("button, [role='button']").filter({ hasText: /^Open$/ }).first();
      await openBlockedBtn.waitFor({ state: "visible", timeout: 10_000 });
      await openBlockedBtn.tap();
      await waitFor(
        `${profile.name} approval card rendered in chat`,
        async () => {
          const text = await readPageText(page);
          const hasPrompt = text.includes("Yes, I trust this folder") || text.includes("Quick safety check") || text.includes("Trust this folder?");
          const hasPreface = text.includes("This choice is saved for this folder and is not a one-time approval.");
          const hasChannel = text.includes("Via screen · sends a guarded terminal keystroke.");
          return hasPrompt && hasPreface && hasChannel ? true : undefined;
        },
        20_000,
      );
      await page.waitForTimeout(250);
      expect(await page.evaluate<number>("document.documentElement.scrollWidth")).toBeLessThanOrEqual(width);

      const trustBox = await scrollAndMeasureButton(page, "Trust folder");
      const denyBox = await scrollAndMeasureButton(page, "Deny");
      expect(trustBox, `${profile.name} chat approval [Trust folder] button`).not.toBeNull();
      expect(denyBox, `${profile.name} chat approval [Deny] button`).not.toBeNull();
      for (const [label, box] of [
        ["Trust folder", trustBox!],
        ["Deny", denyBox!],
      ] as const) {
        expect(box.left, `${profile.name} [${label}] left`).toBeGreaterThanOrEqual(0);
        expect(box.right, `${profile.name} [${label}] right`).toBeLessThanOrEqual(width + 1);
        expect(box.top, `${profile.name} [${label}] top`).toBeGreaterThanOrEqual(0);
        expect(box.bottom, `${profile.name} [${label}] bottom`).toBeLessThanOrEqual(height);
        expect(box.hittable, `${profile.name} [${label}] clickable`).toBe(true);
        expect(box.scrollWidth, `${profile.name} [${label}] button scrollWidth`).toBeLessThanOrEqual(box.clientWidth + 1);
        expect(box.textScrollWidth, `${profile.name} [${label}] text scrollWidth`).toBeLessThanOrEqual(box.textClientWidth + 1);
      }

      const muxHomePill = page.locator("[data-testid='plugin-composer-pill-paseo-mux-mux-home']:visible").first();
      await muxHomePill.waitFor({ state: "visible", timeout: 15_000 });
      const muxHomeBox = await muxHomePill.boundingBox();
      expect(muxHomeBox, `${profile.name} Composer Mux pill`).not.toBeNull();
      expect(muxHomeBox!.x).toBeGreaterThanOrEqual(0);
      expect(muxHomeBox!.x + muxHomeBox!.width).toBeLessThanOrEqual(width + 1);
      expect(muxHomeBox!.y + muxHomeBox!.height).toBeLessThanOrEqual(height);
      await page.screenshot({ path: shot(opts.approvalShot) });

      if (opts.checkTouchAndRefresh) {
        // Verify narrow 360px phone width: scoped `[Trust folder]` and `[Deny]` labels stay untruncated with zero horizontal overflow.
        const narrowWidth = 360;
        try {
          await page.setViewportSize({ width: narrowWidth, height });
          await page.waitForTimeout(250);
          expect(
            await page.evaluate<number>("document.documentElement.scrollWidth"),
            "360px approval card horizontal overflow",
          ).toBeLessThanOrEqual(narrowWidth);
          const narrowTrustBox = await scrollAndMeasureButton(page, "Trust folder");
          const narrowDenyBox = await scrollAndMeasureButton(page, "Deny");
          expect(narrowTrustBox, "360px chat approval [Trust folder] button").not.toBeNull();
          expect(narrowDenyBox, "360px chat approval [Deny] button").not.toBeNull();
          for (const [label, box] of [
            ["Trust folder", narrowTrustBox!],
            ["Deny", narrowDenyBox!],
          ] as const) {
            expect(box.left, `360px [${label}] left`).toBeGreaterThanOrEqual(0);
            expect(box.right, `360px [${label}] right`).toBeLessThanOrEqual(narrowWidth + 1);
            expect(box.top, `360px [${label}] top`).toBeGreaterThanOrEqual(0);
            expect(box.bottom, `360px [${label}] bottom`).toBeLessThanOrEqual(height);
            expect(box.hittable, `360px [${label}] clickable`).toBe(true);
            expect(box.scrollWidth, `360px [${label}] button scrollWidth`).toBeLessThanOrEqual(box.clientWidth + 1);
            expect(box.textScrollWidth, `360px [${label}] text scrollWidth`).toBeLessThanOrEqual(box.textClientWidth + 1);
          }
        } finally {
          await page.setViewportSize({ width, height });
          await page.waitForTimeout(200);
        }
      }

      // 7. Composer `Queued (1)` pill & popover on narrow viewport using zero-token held turn + steer in fake-claude.
      const gateName = `mob-q-${profile.id}`;
      const primaryPrompt = `HOLD:${gateName} hold-for-${profile.id}`;
      const steerPrompt = `queued-pill-${profile.id}`;
      const releaseFile = join(gateDir, `${gateName}.release`);
      const startedFile = join(gateDir, `${gateName}.started`);
      let holdSent = false;
      let steerSent = false;

      try {
        // Navigate back to Mux Overview via the Composer `Mux` pill, then tap the `E2E Fake Claude` row.
        // (Narrow mobile viewports do not render a horizontal desktop tab strip.)
        await muxHomePill.tap();
        await page.getByText("mob-ws", { exact: false }).first().waitFor({ state: "visible", timeout: 15_000 });
        const fakeRow = page
          .locator("button[aria-label*='E2E Fake Claude'], [role='button'][aria-label*='E2E Fake Claude']")
          .first();
        await fakeRow.waitFor({ state: "visible", timeout: 15_000 });
        await fakeRow.scrollIntoViewIfNeeded();
        await fakeRow.tap();
        await page.locator("[data-testid='plugin-composer-pill-paseo-mux-mux-home']:visible").first().waitFor({ state: "visible", timeout: 15_000 });

        // The compact bar has model + thinking only; the backend is a row in the sheet opened from the model name.
        expect(await page.locator("[data-testid='mux-backend-label']:visible").count(), `${profile.name} compact bar`).toBe(0);
        await page.locator("[data-testid='combined-model-selector']:visible").first().tap();
        const backendRow = page.getByTestId("agent-controls-settings-list").getByTestId("mux-backend-label");
        await backendRow.waitFor({ state: "visible", timeout: 15_000 });
        await backendRow.scrollIntoViewIfNeeded();
        await page.waitForTimeout(350);
        // biome-ignore lint/performance/useDomNodeTextContent: Playwright Locator.innerText() reads visible rendered text.
        const backendRowLines = (await backendRow.innerText()).split("\n").map((line) => line.trim()).filter(Boolean);
        expect(backendRowLines, `${profile.name} sheet Backend row`).toEqual(["Backend", "tmux"]);
        const backendRowBox = await backendRow.boundingBox();
        expect(backendRowBox, `${profile.name} sheet Backend row box`).not.toBeNull();
        expect(backendRowBox!.x).toBeGreaterThanOrEqual(0);
        expect(backendRowBox!.x + backendRowBox!.width).toBeLessThanOrEqual(width + 1);
        // A full-width row, not a label floating at the left edge of the sheet.
        expect(backendRowBox!.width).toBeGreaterThan(width * 0.8);
        expect(backendRowBox!.y + backendRowBox!.height).toBeLessThanOrEqual(height);
        if (opts.sheetShots) {
          await page.screenshot({ path: shot(opts.sheetShots.backend) });
        }
        await page.locator("[aria-label='Close']:visible").last().tap();
        await backendRow.waitFor({ state: "detached", timeout: 10_000 });

        holdSent = true;
        await client.sendMessage(fakeClaudeAgentId, primaryPrompt, { messageId: `msg-hold-${profile.id}` });
        await waitFor(`${profile.name} held turn started`, () => (existsSync(startedFile) ? true : undefined), 20_000);
        await waitFor(
          `${profile.name} agent status running`,
          async () => (extractAgentStatus(await client.fetchAgent(fakeClaudeAgentId)) === "running" ? true : undefined),
          15_000,
        );

        steerSent = true;
        await client.sendMessage(fakeClaudeAgentId, steerPrompt, {
          messageId: `msg-steer-${profile.id}`,
          activeTurnBehavior: "steer",
        });
        await waitFor(
          `${profile.name} backend pending steer present`,
          async () => {
            const snap = await call(muxPendingSteersRpc, { agentId: fakeClaudeAgentId });
            return snap.items.some((item) => item.text === steerPrompt) ? snap : undefined;
          },
          15_000,
        );

        const queuedPill = page.locator("[data-testid='plugin-composer-pill-paseo-mux-mux-pending-steers']:visible").first();
        await queuedPill.waitFor({ state: "visible", timeout: 15_000 });
        // biome-ignore lint/performance/useDomNodeTextContent: Playwright Locator.innerText() reads visible rendered text.
        expect((await queuedPill.innerText()).trim()).toBe("Queued (1)");
        const queuedBox = await queuedPill.boundingBox();
        expect(queuedBox, `${profile.name} Queued (1) pill box`).not.toBeNull();
        expect(queuedBox!.x).toBeGreaterThanOrEqual(0);
        expect(queuedBox!.x + queuedBox!.width).toBeLessThanOrEqual(width + 1);
        expect(queuedBox!.y + queuedBox!.height).toBeLessThanOrEqual(height);
        expect(await page.evaluate<number>("document.documentElement.scrollWidth")).toBeLessThanOrEqual(width);

        // Tap `Queued (1)` pill and verify its popover/bottom-sheet renders cleanly without horizontal overflow.
        await queuedPill.tap();
        await page.getByText("Queued in Claude Code (1)", { exact: false }).first().waitFor({ state: "visible", timeout: 10_000 });
        await page.getByText(steerPrompt, { exact: false }).first().waitFor({ state: "visible", timeout: 10_000 });
        await page.waitForTimeout(350);
        expect(await page.evaluate<number>("document.documentElement.scrollWidth")).toBeLessThanOrEqual(width);
        if (opts.sheetShots) {
          await page.screenshot({ path: shot(opts.sheetShots.queued) });
        }
        await dismissMobileSheet(page, "Queued in Claude Code (1)");

        // Tap Composer `Mux` pill to verify navigation back to Mux Overview works on narrow viewport
        // (this also cleanly unmounts `MuxChatViewer` so its active-viewer lease sends `viewing: false` before context teardown).
        await page.locator("[data-testid='plugin-composer-pill-paseo-mux-mux-home']:visible").first().tap();
        await page.getByText("mob-ws", { exact: false }).first().waitFor({ state: "visible", timeout: 15_000 });
        await page.waitForTimeout(300);
      } finally {
        if (holdSent) {
          await writeFile(releaseFile, "go\n", "utf8").catch(() => {});
          if (steerSent) {
            await waitFor(
              `${profile.name} fake-claude steer drained and idle`,
              async () => {
                const tl = await client.fetchAgentTimeline(fakeClaudeAgentId);
                const hasSteerReply = extractTimelineTexts(tl).some((t) => t.text.includes(`echo: ${steerPrompt}`));
                if (!hasSteerReply) return undefined;
                const snap = await client.fetchAgent(fakeClaudeAgentId);
                return extractAgentStatus(snap) === "idle" ? true : undefined;
              },
              25_000,
            ).catch(() => {});
          }
        }
      }
    } finally {
      await context.close().catch(() => {});
    }
  }

  beforeAll(async () => {
    if (paseoVersion && paseoVersion !== PINNED_PASEO_VERSION) {
      const message = `Paseo CLI version mismatch: running ${paseoVersion} (${PASEO_BIN}), pinned baseline is ${PINNED_PASEO_VERSION}. Set PASEO_MUX_E2E_PASEO_BIN or PASEO_WEB_UI_DIST_DIR to align.`;
      if (STRICT_VERSION) throw new Error(message);
      console.warn(`[test:e2e:frontend:mobile] WARNING: ${message}`);
    }

    await mkdir(SCREENSHOT_DIR, { recursive: true });
    // Keep root path short so macOS Unix sockets (`TMUX_TMPDIR`, `herdr-core`) stay under the 104-byte sun_path cap.
    root = await realpath(await mkdtemp("/tmp/pmx-fem-"));
    paseoHome = join(root, "paseo");
    workDir = join(root, "work");
    hcWorkDir = join(root, "hcw");
    resumeDir = join(root, "resume");
    binDir = join(root, "bin");
    eventLogPath = join(root, "events.jsonl");
    gateDir = join(root, "gates");
    approvalKeyLog = join(root, "approval-keys.jsonl");
    daemonLog = join(root, "daemon.out");

    for (const dir of [
      paseoHome,
      workDir,
      hcWorkDir,
      resumeDir,
      binDir,
      join(binDir, "claude-code"),
      gateDir,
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

    // Two saved Claude Code sessions for the phone check of `+ New` → Session.
    const savedDir = join(root, "h", ".claude", "projects", encodeClaudeCwd(resumeDir));
    await mkdir(savedDir, { recursive: true });
    for (const [n, text] of ["Fix the flaky login test that only fails on slow machines and in the nightly run", "Second session"].entries()) {
      const base = { cwd: resumeDir, isSidechain: false, sessionId: `00000000-0000-4000-8000-00000000000${n}` };
      const lines = [
        { ...base, type: "user", uuid: "u", message: { role: "user", content: text } },
        { ...base, type: "assistant", uuid: "a", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } },
      ];
      await writeFile(join(savedDir, `${base.sessionId}.jsonl`), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8");
    }

    // Deterministic fake `claude` CLI (zero LLM tokens) + interactive real-PTY approval replay script (`claude-code/replay.mjs`).
    const nodeLink = join(binDir, "node");
    await symlink(process.execPath, nodeLink);
    const fakeClaudeSource = await readFile(FAKE_CLAUDE_SRC, "utf8");
    const claudeBin = join(binDir, "claude");
    await writeFile(claudeBin, `#!${nodeLink}\n${fakeClaudeSource}`, "utf8");
    await chmod(claudeBin, 0o755);

    // Isolate `rex` (prevent macOS `/Applications/Rex.app/Contents/MacOS/rex` fallback) and unstubbed host agent CLIs.
    await writeRexUnreachableStub(binDir);
    await writeUnavailableAgentCliStubs(binDir, { exclude: ["claude"] });

    const replaySource = await readFile(TUI_REPLAY_PTY_SCRIPT, "utf8");
    const replayScriptBin = join(binDir, "claude-code", "replay.mjs");
    await writeFile(replayScriptBin, replaySource, "utf8");
    await chmod(replayScriptBin, 0o755);

    // Build recorded 3-step `trust-prompt-allow` PTY replay script (00-initial -> Down -> 01-after-down -> Enter -> 02-after-enter).
    const trustSeq = loadRecordedTuiSequence("claude", "trust-prompt-allow");
    const approvalReplayConfigPath = join(root, "approval-replay.json");
    await writeFile(
      approvalReplayConfigPath,
      JSON.stringify(
        {
          logFile: approvalKeyLog,
          steps: trustSeq.steps.map((step, index) => ({
            label: step.label,
            screen: step.screen,
            ...(index > 0 && step.keys ? { expectKeys: step.keys } : {}),
          })),
        },
        null,
        2,
      ),
      "utf8",
    );

    port = await allocateFreePort();
    origin = `http://127.0.0.1:${port}`;
    env = buildSandboxEnv(root, paseoHome, port, binDir, eventLogPath, gateDir);

    await writeIsolatedDaemonConfig(paseoHome, {
      features: { webUi: { enabled: true } },
      daemon: { listen: `127.0.0.1:${port}` },
    });

    // Start isolated herdr-core so BOTH herdr-core and tmux are reachable (enabling multi-backend filter chips & NewSheet Backend picker).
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

    client = createHostClient(`ws://127.0.0.1:${port}`, { clientId: "paseo-mux-frontend-mobile-e2e", clientType: "cli" });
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

    // Disable Rex via absent sandbox path so macOS hosts never spawn host Rex daemons.
    await writeSettings({ backendMode: "auto", defaultLaunchBackend: "auto", rexBin: join(root, "bin", "no-rex") });

    await waitFor("mux providers registered", async () => {
      const snap = await client.getProvidersSnapshot();
      const ids = snap.entries.map((entry) => String(entry.provider));
      return ["mux-agy", "mux-claude", "mux-codex", "mux-pi"].every((id) => ids.includes(id)) ? ids : undefined;
    });

    // Create 1 herdr-core workspace (`hc-ws`) so `multiBackend` is true (renders Backend filter chip row alongside Status).
    await call(muxWorkspaceCreateRpc, { cwd: hcWorkDir, label: "hc-ws", backend: "herdr-core" });

    // Create 1 tmux workspace (`mob-ws`) with 3 panes:
    // 0: deterministic `fake-claude.cjs` (for `Queued (1)` pill + `Finished` unread green dot bidirectional sync)
    // 1: interactive `tui-replay-pty.mjs` showing real `trust-prompt-allow` (for mobile approval card + live sync)
    // 2: zero-LLM `pi` stub (for mobile `PaneSheet` + in-sheet close confirmation)
    const ws = await call(muxWorkspaceCreateRpc, { cwd: workDir, label: "mob-ws", backend: "tmux" });
    tmuxWorkspaceId = ws.workspaceId;
    fakeClaudePaneId = ws.terminalId!;
    const p1 = await call(muxPaneCreateRpc, { workspaceId: tmuxWorkspaceId });
    approvalPaneId = p1.terminalId;
    const p2 = await call(muxPaneCreateRpc, { workspaceId: tmuxWorkspaceId });
    piPaneId = p2.terminalId;

    // Resize tmux window to 120×40 so the 120-column recorded approval fixture renders without line wrapping,
    // and assign deterministic pane titles so Overview rows and screenshots never depend on the host's hostname.
    await tmux(["resize-window", "-t", approvalPaneId.slice("tmux:".length), "-x", "120", "-y", "40"]).catch(() => {});
    await tmux(["select-pane", "-t", fakeClaudePaneId.slice("tmux:".length), "-T", "E2E Fake Claude"]);
    await tmux(["select-pane", "-t", approvalPaneId.slice("tmux:".length), "-T", "E2E Live Approval"]);
    await tmux(["select-pane", "-t", piPaneId.slice("tmux:".length), "-T", "E2E Pi Stub"]);

    // Launch fake-claude, interactive approval replay, and pi stub.
    await tmux(["send-keys", "-t", fakeClaudePaneId.slice("tmux:".length), `cd "${workDir}" && "${claudeBin}"`, "Enter"]);
    await tmux([
      "send-keys",
      "-t",
      approvalPaneId.slice("tmux:".length),
      `cd "${workDir}" && "${nodeLink}" "${replayScriptBin}" "${approvalReplayConfigPath}"`,
      "Enter",
    ]);
    await tmux(["send-keys", "-t", piPaneId.slice("tmux:".length), "bash -c 'exec -a pi /bin/sleep 300'", "Enter"]);

    await waitFor(
      "fake-claude (idle), approval replay (blocked), and pi panes detected by mux.overview",
      async () => {
        const overview = await call(muxOverviewRpc, {});
        const agents = overview.workspaces.flatMap((w) => w.tabs.flatMap((t) => t.agents));
        const fake = agents.find((a) => a.terminalId === fakeClaudePaneId && a.kind === "claude" && (a.status === "idle" || a.status === "done"));
        const approval = agents.find((a) => a.terminalId === approvalPaneId && a.kind === "claude" && a.status === "blocked");
        const pi = agents.find((a) => a.terminalId === piPaneId && a.kind === "pi");
        return fake && approval && pi ? true : undefined;
      },
      25_000,
    );

    // Bind Paseo chats to fake-claude and live approval replay panes in the SAME Paseo workspace.
    const fakeAgent = await client.createAgent({
      provider: "mux-claude",
      cwd: workDir,
      title: "E2E Fake Claude",
      providerOptions: { [MUX_BIND_OPTION]: { terminalId: fakeClaudePaneId, paneId: fakeClaudePaneId } },
    });
    fakeClaudeAgentId = fakeAgent.id;

    const approvalAgent = await client.createAgent({
      provider: "mux-claude",
      cwd: workDir,
      workspaceId: fakeAgent.workspaceId,
      title: "E2E Live Approval",
      providerOptions: { [MUX_BIND_OPTION]: { terminalId: approvalPaneId, paneId: approvalPaneId } },
    });
    approvalAgentId = approvalAgent.id;

    browser = await chromium.launch({
      executablePath: chromiumExe!,
      headless: true,
      args: ["--no-sandbox"],
    });
  }, 180_000);

  afterAll(async () => {
    const problems: string[] = [];
    const fakePids = new Set((await readFakeClaudeEvents(eventLogPath)).map((e) => e.pid).filter((p) => p > 0));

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

    // Audit flushed daemon.log + daemon.out after daemon exit and before removing sandbox files.
    if (paseoHome) {
      const logViolations = await auditDaemonLogFiles({ paseoHome, daemonOutPath: daemonLog });
      if (logViolations.length > 0) problems.push(formatLogViolations(logViolations));
    }

    if (root) {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      if (existsSync(root)) problems.push(`sandbox ${root} was not removed`);
    }
    if (problems.length > 0) throw new Error(problems.join("; "));
  }, 60_000);

  it("verifies iPhone 15 Pro (393×852, touch) Overview layout, filter chips, all sheets, Refresh RPC, approval card, and Composer Mux + Queued (1) pills", async () => {
    await verifyMobileViewportSuite(IPHONE_15_PRO, {
      checkTouchAndRefresh: true,
      overviewShot: "09-overview-iphone15pro-393.png",
      approvalShot: "13-chat-approval-iphone15pro-393.png",
      sheetShots: {
        backends: "10-backends-sheet-iphone15pro-393.png",
        newSheet: "11-new-sheet-iphone15pro-393.png",
        paneSheet: "12-pane-sheet-iphone15pro-393.png",
        queued: "14-chat-queued-iphone15pro-393.png",
        backend: "17-backend-row-model-sheet-iphone15pro-393.png",
      },
    });
  }, 120_000);

  it("verifies Pixel 7 (412×915, touch) Overview layout, filter chips, all sheets, approval card, and Composer Mux + Queued (1) pills", async () => {
    await verifyMobileViewportSuite(PIXEL_7, {
      checkTouchAndRefresh: false,
      overviewShot: "15-overview-pixel7-412.png",
      approvalShot: "16-chat-approval-pixel7-412.png",
    });
  }, 120_000);

  it("verifies 375pt mobile viewport 3-backend workspace header readability and chat composer without mux-model pill (#251)", async () => {
    const width = 375;
    const height = 812;
    const threeBackendCwd = "/tmp/e2e-3-backends/my-awesome-project";
    const longRawModel = "anthropic/claude-opus-4-6-20260514-experimental-long";

    const patchThreeBackendAndLongModel = (raw: string): string => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return raw;
      }
      let changed = false;
      const visit = (node: unknown) => {
        if (!node || typeof node !== "object") return;
        if (Array.isArray(node)) {
          for (const item of node) visit(item);
          return;
        }
        const obj = node as Record<string, unknown>;
        if (Array.isArray(obj.workspaces) && obj.connection && typeof obj.piEnabled === "boolean") {
          const workspaces = obj.workspaces as Array<Record<string, unknown>>;
          if (!workspaces.some((w) => w && w.workspaceId === "hc:ws:e2e-3b")) {
            const makeThreeBackendWs = (backend: "herdr-core" | "rex" | "tmux", wsId: string, termId: string, num: number) => ({
              backend,
              workspaceId: wsId,
              number: num,
              label: "my-awesome-project",
              focused: false,
              cwd: threeBackendCwd,
              status: "idle",
              tabs: [
                {
                  tabId: `${wsId}:t1`,
                  number: 1,
                  label: "main",
                  focused: false,
                  status: "idle",
                  agents: [
                    {
                      backend,
                      terminalId: termId,
                      paneId: termId,
                      name: null,
                      title: `${backend} agent`,
                      kind: "claude",
                      harness: "Claude Code",
                      provider: "mux-claude",
                      status: "idle",
                      cwd: threeBackendCwd,
                      paseoAgentId: null,
                      attachCommand: `${backend} attach ${termId}`,
                      attach: null,
                      inputReady: true,
                      canRestart: false,
                      paneNumber: 1,
                      plain: false,
                      finishedUnseen: false,
                    },
                  ],
                },
              ],
            });
            workspaces.push(
              makeThreeBackendWs("herdr-core", "hc:ws:e2e-3b", "hc:t-3b", 91),
              makeThreeBackendWs("rex", "rex:ws:e2e-3b", "rex:block:3b", 92),
              makeThreeBackendWs("tmux", "tmux:ws:e2e-3b", "tmux:%993", 93),
            );
            changed = true;
          }
        }
        if (obj.id === fakeClaudeAgentId && typeof obj.provider === "string" && obj.provider.startsWith("mux-")) {
          const existingInfo = obj.runtimeInfo && typeof obj.runtimeInfo === "object" ? (obj.runtimeInfo as Record<string, unknown>) : {};
          obj.runtimeInfo = {
            ...existingInfo,
            model: longRawModel,
            thinkingOptionId: "high",
          };
          changed = true;
        }
        for (const val of Object.values(obj)) {
          if (val && typeof val === "object") visit(val);
        }
      };
      visit(parsed);
      return changed ? JSON.stringify(parsed) : raw;
    };

    const context = await browser!.newContext({
      viewport: { width, height },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
    });
    try {
      const page = await context.newPage();
      browserLogs.attachPage(page, "mobile-375");
      await page.route(/:(6767)\b/, (route) => route.abort());
      await page.routeWebSocket(/.*/, (ws) => {
        if (/:(6767)\b/.test(ws.url())) {
          void ws.close({ code: 1008, reason: "Blocked connection to :6767 during frontend E2E." });
          return;
        }
        const server = ws.connectToServer();
        ws.onMessage((msg) => server.send(msg));
        server.onMessage((msg) => {
          ws.send(typeof msg === "string" ? patchThreeBackendAndLongModel(msg) : msg);
        });
      });
      await page.addInitScript(() => {
        const storage = (
          globalThis as unknown as {
            localStorage?: { getItem(k: string): string | null; setItem(k: string, v: string): void };
          }
        ).localStorage;
        if (storage && !storage.getItem("@paseo:onboarding")) {
          storage.setItem("@paseo:onboarding", JSON.stringify({ completedAt: new Date(0).toISOString() }));
        }
      });
      await page.goto(origin, { waitUntil: "domcontentloaded" });
      await approvePluginIfPrompted(page);
      await openMuxOverview(page, "mob-ws");

      // Compact defaults to Status grouping; explicitly switch to Project in SortSheet to verify 3-backend Project header wrapping.
      const sortBtn = page.locator("[aria-label^='Sort and group:']").first();
      await sortBtn.waitFor({ state: "visible", timeout: 10_000 });
      await sortBtn.tap();
      const projectRadio = page.locator("[role='radiogroup'][aria-label='Group by'] [role='radio']").filter({ hasText: "Project" }).first();
      await projectRadio.waitFor({ state: "visible", timeout: 10_000 });
      await projectRadio.tap();
      await page.locator("button, [role='button']").filter({ hasText: /^Done$/ }).last().tap();

      const threeBackendHeader = page
        .locator("[role='heading'][aria-label='my-awesome-project, herdr-core, Rex (Experimental), tmux']:visible")
        .first();
      await threeBackendHeader.waitFor({ state: "visible", timeout: 20_000 });
      await threeBackendHeader.scrollIntoViewIfNeeded();
      await page.waitForTimeout(250);

      interface ThreeBackendHeaderReport {
        readonly viewportWidth: number;
        readonly docScrollWidth: number;
        readonly headerRect: { left: number; right: number; width: number; height: number } | null;
        readonly titleRect: { left: number; right: number; width: number; scrollWidth: number; clientWidth: number } | null;
        readonly badgeRects: Array<{ label: string; left: number; right: number; width: number }>;
      }

      const report = await page.evaluate<ThreeBackendHeaderReport>(`(() => {
        const header = document.querySelector("[role='heading'][aria-label='my-awesome-project, herdr-core, Rex (Experimental), tmux']");
        const hr = header ? header.getBoundingClientRect() : null;
        const titleEl = header
          ? [...header.querySelectorAll("*")].find((c) => c.childElementCount === 0 && (c.textContent || "").trim() === "my-awesome-project")
          : null;
        const tr = titleEl ? titleEl.getBoundingClientRect() : null;
        const badgeLabels = ["herdr-core", "Rex (Experimental)", "tmux"];
        const badgeRects = header
          ? badgeLabels.map((label) => {
              const el = [...header.querySelectorAll("*")].find((c) => c.childElementCount === 0 && (c.textContent || "").trim() === label);
              const r = el ? el.getBoundingClientRect() : null;
              return r ? { label, left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width) } : { label, left: -1, right: -1, width: 0 };
            })
          : [];
        return {
          viewportWidth: window.innerWidth,
          docScrollWidth: document.documentElement.scrollWidth,
          headerRect: hr ? { left: Math.round(hr.left), right: Math.round(hr.right), width: Math.round(hr.width), height: Math.round(hr.height) } : null,
          titleRect: tr ? { left: Math.round(tr.left), right: Math.round(tr.right), width: Math.round(tr.width), scrollWidth: titleEl.scrollWidth, clientWidth: titleEl.clientWidth } : null,
          badgeRects,
        };
      })()`);

      expect(report.viewportWidth).toBe(width);
      expect(report.docScrollWidth, "375pt 3-backend overview horizontal overflow").toBeLessThanOrEqual(width);
      expect(report.headerRect, "3-backend workspace header rect").not.toBeNull();
      expect(report.headerRect!.left).toBeGreaterThanOrEqual(0);
      expect(report.headerRect!.right).toBeLessThanOrEqual(width + 1);
      expect(report.titleRect, "3-backend workspace title rect").not.toBeNull();
      // Previously crushed to ~84px ("my-awes...") by `flexShrink: 0` on backend badges; must now stay clearly readable and untruncated.
      expect(report.titleRect!.width, "workspace title readable width at 375pt with 3 backends").toBeGreaterThanOrEqual(120);
      expect(report.titleRect!.clientWidth, "workspace title must not be crushed below its content width").toBeGreaterThanOrEqual(
        report.titleRect!.scrollWidth - 1,
      );
      expect(report.badgeRects).toHaveLength(3);
      for (const badge of report.badgeRects) {
        expect(badge.width, `375pt badge ${badge.label} width`).toBeGreaterThan(0);
        expect(badge.left, `375pt badge ${badge.label} left`).toBeGreaterThanOrEqual(0);
        expect(badge.right, `375pt badge ${badge.label} right`).toBeLessThanOrEqual(width + 1);
      }
      await page.screenshot({ path: shot("19-overview-375-3backends.png") });

      // Open `E2E Fake Claude` chat to verify no `mux-model` pill is rendered and the 375pt composer does not overflow.
      const fakeRow = page
        .locator("button[aria-label*='E2E Fake Claude']:visible, [role='button'][aria-label*='E2E Fake Claude']:visible")
        .first();
      await fakeRow.waitFor({ state: "visible", timeout: 15_000 });
      await fakeRow.scrollIntoViewIfNeeded();
      await fakeRow.tap();

      const homePill = page.locator("[data-testid='plugin-composer-pill-paseo-mux-mux-home']:visible").first();
      await homePill.waitFor({ state: "visible", timeout: 15_000 });
      await page.waitForTimeout(250);
      expect(await page.locator("[data-testid='plugin-composer-pill-paseo-mux-mux-model']").count()).toBe(0);
      expect(await page.evaluate<number>("document.documentElement.scrollWidth")).toBeLessThanOrEqual(width);
      await page.screenshot({ path: shot("20-chat-model-pill-375.png") });

      // Return to Overview so `MuxChatViewer` cleanly releases its lease before context teardown.
      await homePill.tap();
      await page.getByText("mob-ws", { exact: false }).first().waitFor({ state: "visible", timeout: 15_000 });
      await page.waitForTimeout(250);
    } finally {
      await context.close().catch(() => {});
    }
  }, 120_000);

  it("synchronizes live approval resolution (Mobile -> Desktop + terminal) and Finished unread green dot bidirectionally across Desktop (1440×900) and Mobile (393×852) contexts", async () => {
    const desktopContext = await browser!.newContext({ viewport: { width: 1440, height: 900 } });
    const mobileContext = await browser!.newContext({
      viewport: IPHONE_15_PRO.viewport,
      deviceScaleFactor: IPHONE_15_PRO.deviceScaleFactor,
      isMobile: true,
      hasTouch: true,
    });
    try {
      const { page: desktopPage, wsCounter: desktopWs } = await preparePage(
        desktopContext,
        origin,
        browserLogs,
        "desktop-1440",
      );
      const { page: mobilePage, wsCounter: mobileWs } = await preparePage(
        mobileContext,
        origin,
        browserLogs,
        "mobile-dual-393",
      );
      await approvePluginIfPrompted(desktopPage);
      await approvePluginIfPrompted(mobilePage);

      // Verify both independent BrowserContexts stay focused so live `useOverview` polling & `MuxChatViewer` leases stay active.
      expect(await desktopPage.evaluate<boolean>("document.hasFocus()")).toBe(true);
      expect(await mobilePage.evaluate<boolean>("document.hasFocus()")).toBe(true);

      // --- Part A: Live Approval Sync (Mobile taps [Trust folder] -> Desktop UI & terminal pane both advance/clear) ---
      // Desktop opens the live approval chat and sees BOTH the approval card AND sidebar blocked badge (`1`).
      const desktopWsRow = desktopPage.getByTestId("sidebar-project-workspace-list-scroll").getByText("work", { exact: true }).last();
      await desktopWsRow.waitFor({ state: "visible", timeout: 15_000 });
      await desktopWsRow.click();
      const desktopApprovalTab = desktopPage.getByTestId(`workspace-tab-agent_${approvalAgentId}`);
      await desktopApprovalTab.waitFor({ state: "visible", timeout: 15_000 });
      await desktopApprovalTab.click();
      await waitFor(
        "Desktop approval card visible",
        async () => {
          const text = await readPageText(desktopPage);
          return text.includes("Yes, I trust this folder") || text.includes("Quick safety check") || text.includes("Trust this folder?") ? true : undefined;
        },
        20_000,
      );
      await desktopPage.getByTestId("mux-sidebar-badge-blocked").waitFor({ state: "visible", timeout: 15_000 });

      // Mobile opens Overview -> sees `1 agent needs you` -> taps `Open` (one tap) to jump to the approval chat -> taps `[Trust folder]`.
      await openMuxOverview(mobilePage, "mob-ws");
      await mobilePage.getByText("1 agent needs you", { exact: false }).first().waitFor({ state: "visible", timeout: 20_000 });
      await mobilePage.locator("button, [role='button']").filter({ hasText: /^Open$/ }).first().tap();
      await waitFor(
        "Mobile approval card visible",
        async () => {
          const text = await readPageText(mobilePage);
          return text.includes("Yes, I trust this folder") || text.includes("Quick safety check") || text.includes("Trust this folder?") ? true : undefined;
        },
        20_000,
      );

      const mobileAllowBtn = mobilePage.getByRole("button", { name: "Trust folder", exact: true }).last();
      await mobileAllowBtn.waitFor({ state: "visible", timeout: 10_000 });
      await mobileAllowBtn.tap();

      // 1. Terminal pane advances past the trust prompt to `02-after-enter` idle Claude screen, logging `down` + `enter`.
      await waitFor(
        "tmux approval pane to advance to post-Enter idle screen",
        async () => {
          const { stdout } = await tmux(["capture-pane", "-p", "-t", approvalPaneId.slice("tmux:".length)]);
          return !/Trust this folder\?|Quick safety check/i.test(stdout) && stdout.includes("? for shortcuts") ? stdout : undefined;
        },
        20_000,
      );
      const replayEvents = await readReplayLog(approvalKeyLog);
      const sentKeys = replayEvents.filter((e) => e.type === "key").map((e) => e.key);
      expect(sentKeys).toContain("down");
      expect(sentKeys).toContain("enter");

      // 2. Mobile live approval action card clears and renders the settled `via screen` DecisionRow.
      await waitFor(
        "Mobile approval action card cleared and settled via screen row visible",
        async () => {
          const allowCount = await mobilePage.getByRole("button", { name: "Trust folder", exact: true }).count();
          const text = await readPageText(mobilePage);
          return allowCount === 0 &&
            !text.includes("How would you like to proceed?") &&
            (await hasApprovedViaScreenRow(mobilePage))
            ? true
            : undefined;
        },
        20_000,
      );
      expect(
        await mobilePage.evaluate<number>("document.documentElement.scrollWidth"),
        "Mobile settled via screen DecisionRow horizontal overflow",
      ).toBeLessThanOrEqual(IPHONE_15_PRO.viewport.width);

      // 3. Desktop live approval action card AND sidebar blocked badge clear in real time (without touching Desktop),
      // and Desktop also renders the settled `via screen` DecisionRow.
      await waitFor(
        "Desktop approval action card cleared in real time and settled via screen row visible",
        async () => {
          const allowCount = await desktopPage.getByRole("button", { name: "Trust folder", exact: true }).count();
          const text = await readPageText(desktopPage);
          return allowCount === 0 &&
            !text.includes("How would you like to proceed?") &&
            (await hasApprovedViaScreenRow(desktopPage))
            ? true
            : undefined;
        },
        20_000,
      );
      await desktopPage.getByTestId("mux-sidebar-badge-blocked").waitFor({ state: "detached", timeout: 20_000 });
      // With live overview pushes, the blocked badge clears within ~250ms while `approvalAgentId`'s TurnTracker still
      // holds its post-approval idle settle window; wait for the agent turn to settle while viewed so Part B starts clean.
      await waitFor(
        "approval agent turn settled to idle before starting Part B",
        async () => (extractAgentStatus(await client.fetchAgent(approvalAgentId)) === "idle" ? true : undefined),
        15_000,
      );

      // Names the row that kept its dot and separates "never marked seen" (serverPanes), "push never arrived"
      // (overviewPushes) and "arrived but not rendered" (dotRows still set after a clean push).
      const failWithDotDiagnostics = async (error: unknown, page: Page, ws: WsRpcCounter, screenshot: string): Promise<never> => {
        const pushes = [...ws.overviewPushes()];
        const dotRows = await page
          .evaluate<string[]>(
            `[...document.querySelectorAll("[data-testid='mux-unseen-dot']")].map((el) => el.closest("[aria-label]")?.getAttribute("aria-label") || "(unlabelled row)")`,
          )
          .catch((e) => [`(unreadable: ${String(e)})`]);
        await page.screenshot({ path: shot(screenshot) }).catch(() => {});
        const overview = await call(muxOverviewRpc, {}).catch(() => null);
        throw new Error(
          `${(error as Error).message}\n` +
            `failedAt=${new Date().toISOString()} fakeClaude=${fakeClaudePaneId} approval=${approvalPaneId} pi=${piPaneId}\n` +
            `dotRows=${JSON.stringify(dotRows)}\n` +
            `serverPanes=${JSON.stringify(overview ? summarizeOverviewPanes(overview) : null)}\n` +
            `overviewPushes=${pushes.map((p) => `\n  ${p.at} ${JSON.stringify(p.panes)}`).join("") || "(none)"}\n` +
            `overviewSubs=${JSON.stringify(ws.matching("mux.overview.subscribe"))}\n` +
            `desktopViewingSubs=${JSON.stringify(desktopWs.matching("mux.pane.viewing"))}\n` +
            `mobileViewingSubs=${JSON.stringify(mobileWs.matching("mux.pane.viewing"))}`,
        );
      };

      // --- Part B: Finished Unread Green Dot Bidirectional Sync (Mobile -> Desktop, then Desktop -> Mobile) ---
      // Put BOTH Desktop and Mobile on Mux Overview and start from a clean `seen` baseline (0 unseen dots).
      await call(muxPaneSeenRpc, { terminalId: fakeClaudePaneId });
      await openMuxOverview(desktopPage, "mob-ws");
      await mobilePage.locator("[data-testid='plugin-composer-pill-paseo-mux-mux-home']:visible").first().tap();
      await mobilePage.locator("[aria-label='Filter panes']").first().waitFor({ state: "visible", timeout: 15_000 });

      // Confirm Desktop Overview shows neither `Needs you` nor any `mux-unseen-dot` before triggering background turn 1.
      await waitFor(
        "clean 0 unseen dots baseline on both Desktop and Mobile",
        async () => {
          const dDots = await desktopPage.getByTestId("mux-unseen-dot").count();
          const mDots = await mobilePage.getByTestId("mux-unseen-dot").count();
          const dText = await readPageText(desktopPage);
          return dDots === 0 && mDots === 0 && !/agent(s)? needs? you/i.test(dText) ? true : undefined;
        },
        20_000,
      );

      // Both Desktop and Mobile must use live push subscriptions (`mux.overview.subscribe` + `mux.pane.viewing`).
      const hasSubscribeRequest = (ws: WsRpcCounter, method: string): boolean =>
        ws.matching(method).some((frame) => frame.includes("plugin.rpc.subscribe.request"));
      expect(hasSubscribeRequest(desktopWs, "mux.overview.subscribe"), "Desktop subscribed to mux.overview.subscribe").toBe(true);
      expect(hasSubscribeRequest(mobileWs, "mux.overview.subscribe"), "Mobile subscribed to mux.overview.subscribe").toBe(true);
      expect(hasSubscribeRequest(desktopWs, "mux.pane.viewing"), "Desktop subscribed to mux.pane.viewing").toBe(true);
      expect(hasSubscribeRequest(mobileWs, "mux.pane.viewing"), "Mobile subscribed to mux.pane.viewing").toBe(true);

      // Direction 1: Background turn 1 completes -> BOTH show green dot -> Mobile taps row -> Desktop green dot clears!
      await client.sendMessage(fakeClaudeAgentId, "sync-turn-mobile-views", { messageId: "dual-sync-turn-1" });
      await waitFor(
        "background turn 1 completed in fake-claude",
        async () => {
          const tl = await client.fetchAgentTimeline(fakeClaudeAgentId);
          const done = extractTimelineTexts(tl).some((t) => t.text.includes("echo: sync-turn-mobile-views"));
          if (!done) return undefined;
          return extractAgentStatus(await client.fetchAgent(fakeClaudeAgentId)) === "idle" ? true : undefined;
        },
        20_000,
        100,
      );
      const turnDoneAt = Date.now();

      // Both Desktop and Mobile Overview automatically surface the `Finished` green dot (`mux-unseen-dot`) via push.
      await waitFor(
        "Desktop & Mobile Overview both show Finished green dot after background turn 1",
        async () => {
          const dDots = await desktopPage.getByTestId("mux-unseen-dot").count();
          const mDots = await mobilePage.getByTestId("mux-unseen-dot").count();
          return dDots >= 1 && mDots >= 1 ? true : undefined;
        },
        25_000,
        100,
      ).catch(async (error) => {
        const overview = await call(muxOverviewRpc, {}).catch(() => null);
        const fakeRow = overview?.workspaces.flatMap((w) => w.tabs.flatMap((t) => t.agents)).find((a) => a.terminalId === fakeClaudePaneId);
        const inspectDom = async (p: Page) =>
          await p.evaluate<unknown>(`(() => {
            const pills = [...document.querySelectorAll("[data-testid='plugin-composer-pill-paseo-mux-mux-home'], [data-testid^='mux-chat-viewer-sentinel-']")];
            return pills.map((el) => {
              const r = el.getBoundingClientRect();
              const hiddenAncestors = [];
              let cur = el;
              while (cur && cur !== document.body) {
                const st = getComputedStyle(cur);
                if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0" || st.pointerEvents === "none" || cur.getAttribute("aria-hidden") === "true" || cur.hasAttribute("inert")) {
                  hiddenAncestors.push({ tag: cur.tagName, display: st.display, visibility: st.visibility, opacity: st.opacity, pointerEvents: st.pointerEvents, ariaHidden: cur.getAttribute("aria-hidden"), inert: cur.hasAttribute("inert") });
                }
                cur = cur.parentElement;
              }
              return { testid: el.getAttribute("data-testid"), rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }, rectsLen: el.getClientRects().length, hiddenAncestors };
            });
          })()`);
        const dDom = await inspectDom(desktopPage);
        const mDom = await inspectDom(mobilePage);
        throw new Error(
          `${(error as Error).message}\n` +
            `serverFakeRow=${JSON.stringify({ status: fakeRow?.status, finishedUnseen: fakeRow?.finishedUnseen })}\n` +
            `dDom=${JSON.stringify(dDom)}\n` +
            `mDom=${JSON.stringify(mDom)}\n` +
            `desktopSeenFrames=${JSON.stringify(desktopWs.matching("mux.pane.seen"))}\n` +
            `mobileSeenFrames=${JSON.stringify(mobileWs.matching("mux.pane.seen"))}`,
        );
      });
      const turn1DotElapsedMs = Date.now() - turnDoneAt;
      expect(
        turn1DotElapsedMs,
        `Desktop & Mobile Finished dot push latency (${turn1DotElapsedMs}ms) must stay well under 10s polling`,
      ).toBeLessThan(5_000);
      await desktopPage.screenshot({ path: shot("17-dual-sync-desktop-1440.png") });
      await mobilePage.screenshot({ path: shot("18-dual-sync-mobile-393.png") });

      // Mobile taps the `E2E Fake Claude` row to open/view its chat.
      const mobileFakeRow = mobilePage
        .locator("button[aria-label*='E2E Fake Claude']:visible, [role='button'][aria-label*='E2E Fake Claude']:visible")
        .first();
      await mobileFakeRow.waitFor({ state: "visible", timeout: 10_000 });
      await mobileFakeRow.tap();
      await mobilePage.locator("[data-testid='plugin-composer-pill-paseo-mux-mux-home']:visible").first().waitFor({ state: "visible", timeout: 15_000 });
      const mobileOpenedAt = Date.now();

      // Desktop (untouched, still on Overview) automatically clears its `mux-unseen-dot` in real time via push!
      await waitFor(
        "Desktop green dot cleared in real time after Mobile viewed the chat",
        async () => ((await desktopPage.getByTestId("mux-unseen-dot").count()) === 0 ? true : undefined),
        25_000,
        100,
      ).catch((error) => failWithDotDiagnostics(error, desktopPage, desktopWs, "21-dual-sync-desktop-dot-stuck.png"));
      const desktopClearElapsedMs = Date.now() - mobileOpenedAt;
      expect(
        desktopClearElapsedMs,
        `Desktop Finished dot clear latency (${desktopClearElapsedMs}ms) must stay well under 10s polling`,
      ).toBeLessThan(5_000);

      // Direction 2 (Reverse): Mobile returns to Overview -> background turn 2 -> BOTH show green dot -> Desktop views -> Mobile green dot clears!
      await mobilePage.locator("[data-testid='plugin-composer-pill-paseo-mux-mux-home']:visible").first().tap();
      await mobilePage.locator("[aria-label='Filter panes']").first().waitFor({ state: "visible", timeout: 15_000 });
      // Allow Mobile's `MuxChatViewer` cleanup (`viewing: false`) to settle on the daemon before triggering turn 2.
      await mobilePage.waitForTimeout(500);

      await client.sendMessage(fakeClaudeAgentId, "sync-turn-desktop-views", { messageId: "dual-sync-turn-2" });
      await waitFor(
        "background turn 2 completed in fake-claude",
        async () => {
          const tl = await client.fetchAgentTimeline(fakeClaudeAgentId);
          const done = extractTimelineTexts(tl).some((t) => t.text.includes("echo: sync-turn-desktop-views"));
          if (!done) return undefined;
          return extractAgentStatus(await client.fetchAgent(fakeClaudeAgentId)) === "idle" ? true : undefined;
        },
        20_000,
        100,
      );
      const turn2DoneAt = Date.now();

      await waitFor(
        "Desktop & Mobile Overview both show Finished green dot after background turn 2",
        async () => {
          const dDots = await desktopPage.getByTestId("mux-unseen-dot").count();
          const mDots = await mobilePage.getByTestId("mux-unseen-dot").count();
          return dDots >= 1 && mDots >= 1 ? true : undefined;
        },
        25_000,
        100,
      );
      const turn2DotElapsedMs = Date.now() - turn2DoneAt;
      expect(
        turn2DotElapsedMs,
        `Desktop & Mobile turn 2 Finished dot push latency (${turn2DotElapsedMs}ms) must stay well under 10s polling`,
      ).toBeLessThan(5_000);

      // Desktop clicks the `E2E Fake Claude` row to open/view its chat.
      const desktopFakeRow = desktopPage
        .locator("button[aria-label*='E2E Fake Claude']:visible, [role='button'][aria-label*='E2E Fake Claude']:visible")
        .first();
      await desktopFakeRow.waitFor({ state: "visible", timeout: 10_000 });
      await desktopFakeRow.click();
      await desktopPage.locator("[data-testid='plugin-composer-pill-paseo-mux-mux-home']:visible").first().waitFor({ state: "visible", timeout: 15_000 });
      const desktopOpenedAt = Date.now();

      // Mobile (untouched, still on Overview) automatically clears its `mux-unseen-dot` in real time via push!
      await waitFor(
        "Mobile green dot cleared in real time after Desktop viewed the chat",
        async () => ((await mobilePage.getByTestId("mux-unseen-dot").count()) === 0 ? true : undefined),
        25_000,
        100,
      ).catch((error) => failWithDotDiagnostics(error, mobilePage, mobileWs, "22-dual-sync-mobile-dot-stuck.png"));
      const mobileClearElapsedMs = Date.now() - desktopOpenedAt;
      expect(
        mobileClearElapsedMs,
        `Mobile Finished dot clear latency (${mobileClearElapsedMs}ms) must stay well under 10s polling`,
      ).toBeLessThan(5_000);
    } finally {
      await mobileContext.close().catch(() => {});
      await desktopContext.close().catch(() => {});
    }
  }, 180_000);

  it("leaves the pane open when a double tap on the stacked `Close pane` lands on the confirming button", async () => {
    // A disposable pane: if the tap guard ever breaks, this one really closes.
    const pane = await call(muxPaneCreateRpc, { workspaceId: tmuxWorkspaceId });
    const tmuxPane = pane.terminalId.slice("tmux:".length);
    const context = await browser!.newContext({
      viewport: IPHONE_15_PRO.viewport,
      deviceScaleFactor: IPHONE_15_PRO.deviceScaleFactor,
      isMobile: true,
      hasTouch: true,
    });
    try {
      await tmux(["select-pane", "-t", tmuxPane, "-T", "E2E Double Tap"]);
      await tmux(["send-keys", "-t", tmuxPane, `cd "${workDir}" && "${join(binDir, "claude")}"`, "Enter"]);
      // A restartable agent: `Restart agent` is stacked above `Close pane`, which is what makes the two spots overlap.
      await waitFor(
        "disposable fake-claude pane to be restartable",
        async () => {
          const overview = await call(muxOverviewRpc, {});
          const agent = overview.workspaces.flatMap((w) => w.tabs.flatMap((t) => t.agents)).find((a) => a.terminalId === pane.terminalId);
          return agent?.canRestart && agent.status === "idle" ? true : undefined;
        },
        25_000,
      );
      const { page, wsCounter } = await preparePage(context, origin, browserLogs, "mobile-double-tap");
      await approvePluginIfPrompted(page);
      // Earlier tests may have left every agent idle, and that section starts collapsed: no row is visible yet.
      await openMuxOverview(page, "Idle");
      const idleToggle = page.locator("button[aria-label^='Idle,'], [role='button'][aria-label^='Idle,']").first();
      await idleToggle.waitFor({ state: "visible", timeout: 15_000 });
      if ((await idleToggle.getAttribute("aria-expanded")) !== "true") await idleToggle.tap();
      const more = page.locator("[aria-label='More for E2E Double Tap']").first();
      await more.scrollIntoViewIfNeeded();
      await more.tap();

      const button = (name: RegExp) => page.locator("button, [role='button']").filter({ hasText: name }).last();
      await button(/^Restart agent$/).waitFor({ state: "visible", timeout: 10_000 });
      const trigger = button(/^Close pane$/);
      await (await trigger.elementHandle())!.waitForElementState("stable");
      await trigger.scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
      const triggerBox = (await trigger.boundingBox())!;
      const x = triggerBox.x + triggerBox.width / 2;
      const y = triggerBox.y + triggerBox.height * 0.8;
      await page.touchscreen.tap(x, y);
      await page.touchscreen.tap(x, y);

      await page.waitForTimeout(1_000);
      expect(wsCounter.count("mux.pane.close")).toBe(0);
      expect((await tmux(["list-panes", "-a", "-F", "#{pane_id}"])).stdout.split("\n")).toContain(tmuxPane);
      // The confirmation is open, and its button is under the tapped point: without that the second tap proves nothing.
      const confirmBox = (await button(/^Close pane$/).boundingBox())!;
      expect(y).toBeGreaterThan(confirmBox.y);
      expect(y).toBeLessThan(confirmBox.y + confirmBox.height);
      await button(/^Cancel$/).tap();
    } finally {
      await context.close().catch(() => {});
      await tmux(["kill-pane", "-t", tmuxPane]).catch(() => {});
    }
  }, 90_000);

  it("logged zero uncaught page errors or plugin runtime/schema failures across all mobile & dual-context sessions", async () => {
    browserLogs.assertClean();
    assertPluginLogsClean(await client.getPluginLogs(PLUGIN_ID));
    await assertDaemonLogClean({ paseoHome, daemonOutPath: daemonLog });
    expect([fakeClaudePaneId, approvalPaneId, piPaneId].every((id) => id.startsWith("tmux:%"))).toBe(true);
  }, 30_000);
});
