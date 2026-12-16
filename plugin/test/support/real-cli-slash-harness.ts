/**
 * Shared isolated `herdr-core` + `paseo daemon` harness for the opt-in real-CLI slash delivery suite
 * (`test/real-cli-slash-herdr-core.integration.ts`).
 *
 * Isolation guarantees:
 * - Short sandbox root under `/tmp/pmx-slash-*` (macOS 104-byte Unix socket limit).
 * - Isolated `herdr-core` server (`HC_SOCKET` + `HC_SESSION` + `XDG_CONFIG_HOME/herdr-core/config.toml`).
 * - Isolated `paseo daemon` (`PASEO_HOME`, `PASEO_LISTEN`, `HOME`, `XDG_*`, stubbed `rex`, `backendMode: "herdr-core"`).
 * - Auth seeded into isolated config dirs (Claude env token, Codex `auth.json`, Pi `auth.json`).
 * - **Deliberate host writes/restores:**
 *   1. **Codex `auth.json`:** Codex rotates its OAuth refresh token whenever it refreshes an expired access token.
 *      If Codex modifies the isolated `CODEX_HOME/auth.json` mid-run, teardown atomically writes the refreshed file
 *      back to host `~/.codex/auth.json` (or `$CODEX_HOME/auth.json`) — **only** if the host file is still
 *      byte-for-byte unchanged since sandbox startup — so the host login is not invalidated.
 *   2. **Antigravity (`agy`) `settings.json` around `C4` (`/model`):** `agy` requires host `HOME` for OAuth/Keychain
 *      auth (verified on `agy 1.5.32`: copying `settings.json` into a temp `HOME` hits `Select login method`) and
 *      `/model <arg>` persists `"model"` to host `~/.gemini/antigravity-cli/settings.json` even with session-only
 *      `--settings '{"trustedWorkspaces":["<CWD>"]}'`. `C4` snapshots host `settings.json` right before sending
 *      `/model`, asserts that ONLY `"model"` changed (`trustedWorkspaces` and all other keys identical), and restores
 *      the exact original bytes and timestamps in `finally`. `C6` (`/status`) and teardown verify the host file is
 *      strictly untouched (size, SHA-256, and mtime within 1 ms APFS `utimesSync` rounding).
 * - Teardown kills every server/terminal even on failure.
 */
import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createHostClient } from "@getpaseo/client/node";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { z, ZodType } from "zod";
import { MUX_BIND_OPTION } from "../../shared/model.js";
import { muxOverviewRpc, muxPaneCloseRpc, type OverviewAgent } from "../../shared/rpc.js";
import { writeIsolatedDaemonConfig, writeRexUnreachableStub } from "./e2e-sandbox.js";

const execFileAsync = promisify(execFile);

export type DaemonClient = ReturnType<typeof createHostClient>;
export type DeliveryClassification = "accepted" | "rejected" | "written_not_submitted" | "uncertain";
export type ObservedOverlayState = "closed" | "open" | "unknown";

export const PLUGIN_ID = "paseo-mux";
export const SETTINGS_ID = "mux-connection";
export const HC_BIN = "herdr-core";
const HC_SESSION = "sl";
const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const LEAKY_ENV_PREFIXES = [
  "PASEO_",
  "HC_",
  "HERDR_",
  "REX_",
  "TMUX",
  "CLAUDE",
  "CODEX_",
  "PI_",
  "ANTIGRAVITY_",
  "AGY_",
  "ANTHROPIC_",
  "OPENAI_",
  "GEMINI_",
];

export function hasBinary(bin: string, args: string[]): boolean {
  const res = spawnSync(bin, args, { stdio: "ignore", timeout: 10_000 });
  return res.error === undefined && res.status === 0;
}

export function readBinaryVersion(bin: string, args = ["--version"]): string {
  const res = spawnSync(bin, args, { encoding: "utf8", timeout: 10_000 });
  if (res.error || res.status !== 0) return "unavailable";
  return `${res.stdout ?? ""}${res.stderr ?? ""}`.trim().split(/\r?\n/, 1)[0] ?? "unknown";
}

export async function waitFor<T>(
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

export interface HostAgyFingerprint {
  exists: boolean;
  mtimeMs: number;
  size: number;
  sha256: string | null;
}

export interface HostAgySettingsSnapshot {
  path: string;
  exists: boolean;
  bytes: Buffer | null;
  atime: Date | null;
  mtime: Date | null;
}

function hostAgySettingsPath(): string {
  return join(homedir(), ".gemini", "antigravity-cli", "settings.json");
}

export function readHostAgySettingsFingerprint(): HostAgyFingerprint {
  const settingsPath = hostAgySettingsPath();
  try {
    const st = statSync(settingsPath);
    const sha256 = createHash("sha256").update(readFileSync(settingsPath)).digest("hex");
    return { exists: true, mtimeMs: st.mtimeMs, size: st.size, sha256 };
  } catch {
    return { exists: false, mtimeMs: 0, size: 0, sha256: null };
  }
}

export function snapshotHostAgySettings(): HostAgySettingsSnapshot {
  const settingsPath = hostAgySettingsPath();
  try {
    const st = statSync(settingsPath);
    return {
      path: settingsPath,
      exists: true,
      bytes: readFileSync(settingsPath),
      atime: st.atime,
      mtime: st.mtime,
    };
  } catch {
    return { path: settingsPath, exists: false, bytes: null, atime: null, mtime: null };
  }
}

/** Assert that at most the top-level `"model"` key changed in host `agy` `settings.json` (e.g. during `C4 /model`). */
export function assertOnlyHostAgyModelChanged(before: HostAgySettingsSnapshot): void {
  if (!before.exists || before.bytes === null) {
    if (existsSync(before.path)) {
      throw new Error("host ~/.gemini/antigravity-cli/settings.json was unexpectedly created during agy C4");
    }
    return;
  }
  const afterBytes = readFileSync(before.path);
  if (afterBytes.equals(before.bytes)) return;
  const beforeObj = JSON.parse(before.bytes.toString("utf8")) as Record<string, unknown>;
  const afterObj = JSON.parse(afterBytes.toString("utf8")) as Record<string, unknown>;
  const { model: _beforeModel, ...beforeRest } = beforeObj;
  const { model: _afterModel, ...afterRest } = afterObj;
  if (JSON.stringify(beforeRest) !== JSON.stringify(afterRest)) {
    throw new Error("host ~/.gemini/antigravity-cli/settings.json mutated keys other than 'model' during agy C4");
  }
}

/** Restore host `agy` `settings.json` bytes and timestamps from a pre-C4 snapshot. */
export function restoreHostAgySettings(snapshot: HostAgySettingsSnapshot): void {
  if (!snapshot.exists || snapshot.bytes === null) return;
  const current = existsSync(snapshot.path) ? readFileSync(snapshot.path) : null;
  if (current === null || !current.equals(snapshot.bytes)) {
    writeFileSync(snapshot.path, snapshot.bytes);
  }
  if (snapshot.atime && snapshot.mtime) {
    utimesSync(snapshot.path, snapshot.atime, snapshot.mtime);
  }
}

export interface ClaudeAuthSeed {
  env: Record<string, string>;
  apiKey: string | null;
  auth: "api_key" | "oauth";
}

/** Resolve host Claude auth without copying credential files into the isolated `CLAUDE_CONFIG_DIR`. */
export function resolveHostClaudeAuth(): ClaudeAuthSeed | null {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (apiKey) return { env: { ANTHROPIC_API_KEY: apiKey }, apiKey, auth: "api_key" };
  const envToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  if (envToken) return { env: { CLAUDE_CODE_OAUTH_TOKEN: envToken }, apiKey: null, auth: "oauth" };
  const hostConfigDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  try {
    const settings = JSON.parse(readFileSync(join(hostConfigDir, "settings.json"), "utf8")) as {
      env?: Record<string, unknown>;
    };
    const sEnv = settings?.env;
    if (sEnv && typeof sEnv === "object" && typeof sEnv.ANTHROPIC_AUTH_TOKEN === "string" && sEnv.ANTHROPIC_AUTH_TOKEN) {
      const env: Record<string, string> = { ANTHROPIC_AUTH_TOKEN: sEnv.ANTHROPIC_AUTH_TOKEN };
      for (const k of [
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL",
        "ANTHROPIC_DEFAULT_SONNET_MODEL",
        "ANTHROPIC_DEFAULT_OPUS_MODEL",
        "ANTHROPIC_SMALL_FAST_MODEL",
      ]) {
        const val = sEnv[k];
        if (typeof val === "string" && val) env[k] = val;
      }
      return { env, apiKey: null, auth: "api_key" };
    }
  } catch {
    // Fall through to OAuth credentials.
  }
  try {
    const parsed = JSON.parse(readFileSync(join(hostConfigDir, ".credentials.json"), "utf8")) as {
      claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown };
    };
    const oauth = parsed?.claudeAiOauth;
    const token = typeof oauth?.accessToken === "string" ? oauth.accessToken : null;
    const expiresAt = typeof oauth?.expiresAt === "number" ? oauth.expiresAt : null;
    if (token && (expiresAt === null || expiresAt > Date.now() + 5 * 60_000)) {
      return { env: { CLAUDE_CODE_OAUTH_TOKEN: token }, apiKey: null, auth: "oauth" };
    }
  } catch {
    // Ignore missing/unreadable file.
  }
  return null;
}

export function hostCodexAuthPath(): string {
  return join(process.env.CODEX_HOME || join(homedir(), ".codex"), "auth.json");
}

export function hostPiAuthPath(): string {
  return join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "auth.json");
}

export function hostPiModelsPath(): string {
  return join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "models.json");
}

export interface SendViaPaseoResult {
  delivery: DeliveryClassification;
  code: string | null;
  reason: string | null;
  message: string | null;
}

export interface PaseoStateSnapshot {
  status: string | undefined;
  terminalOverlay: ObservedOverlayState;
  notices: Array<{ id?: string; title?: string; description?: string }>;
  timelineTexts: Array<{ type: string; text: string }>;
  model: string | undefined;
  overviewAgent: OverviewAgent | undefined;
}

function extractNotices(snapshot: unknown): Array<{ id?: string; title?: string; description?: string }> {
  const rec = snapshot as {
    agent?: { notices?: Array<{ id?: string; title?: string; description?: string }> };
    notices?: Array<{ id?: string; title?: string; description?: string }>;
  } | null;
  return rec?.agent?.notices ?? rec?.notices ?? [];
}

function deriveOverlayState(notices: ReadonlyArray<{ id?: string; title?: string }>): ObservedOverlayState {
  const overlayNotice = notices.find((n) => n.id === "terminal-overlay");
  if (!overlayNotice) return "closed";
  if (/may be open/i.test(overlayNotice.title ?? "")) return "unknown";
  return "open";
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

function extractAgentStatus(snapshot: unknown): string | undefined {
  const rec = snapshot as { agent?: { status?: string }; status?: string } | null;
  return rec?.agent?.status ?? rec?.status;
}

function extractAgentModel(snapshot: unknown): string | undefined {
  const rec = snapshot as {
    agent?: { model?: string | null; runtimeInfo?: { model?: string | null } };
    model?: string | null;
    runtimeInfo?: { model?: string | null };
  } | null;
  const model = rec?.agent?.runtimeInfo?.model ?? rec?.runtimeInfo?.model ?? rec?.agent?.model ?? rec?.model;
  return typeof model === "string" && model.trim() ? model.trim() : undefined;
}

export interface SlashSandbox {
  root: string;
  screensDir: string;
  homeDir: string;
  paseoHome: string;
  hcSocket: string;
  env: NodeJS.ProcessEnv;
  client: DaemonClient;
  hostHome: string;
  claudeWorkDir: string;
  codexWorkDir: string;
  agyWorkDir: string;
  piWorkDir: string;
  piAgentDir: string;
  piNoCompanionDir: string;
  invoke: (method: string, input: unknown) => Promise<unknown>;
  call: <I extends ZodType, O extends ZodType>(contract: PluginRpcContract<I, O>, input: z.input<I>) => Promise<z.output<O>>;
  hc: (args: string[]) => Promise<{ stdout: string; stderr: string }>;
  readScreen: (address: string) => Promise<string>;
  typeDraft: (address: string, text: string) => Promise<void>;
  sendHcLine: (address: string, text: string) => Promise<void>;
  spawnHcAgent: (cwd: string, argv: string[], extraEnv?: Record<string, string>) => Promise<{ address: string; terminalId: string }>;
  killHcTerminal: (address: string) => Promise<void>;
  bindPaseoChat: (provider: string, cwd: string, terminalId: string, title?: string) => Promise<string>;
  unbindPaseoChat: (agentId: string, terminalId?: string) => Promise<void>;
  sendViaPaseo: (agentId: string, text: string) => Promise<SendViaPaseoResult>;
  inspectPaseoState: (agentId: string, terminalId: string) => Promise<PaseoStateSnapshot>;
  saveScreen: (agent: string, caseId: string, label: string, screen: string, extra?: Record<string, unknown>) => Promise<string>;
  teardown: () => Promise<void>;
}

export async function createSlashSandbox(options?: {
  claudeModel?: string;
  codexModel?: string;
  piDefaultModel?: string;
}): Promise<SlashSandbox> {
  const hostHome = homedir();
  const hostAgyBefore = readHostAgySettingsFingerprint();
  const root = await realpath(await mkdtemp("/tmp/pmx-slash-"));
  const screensDir = await realpath(await mkdtemp("/tmp/pmx-slash-screens-"));
  const paseoHome = join(root, "p");
  const socket = join(root, "d.sock");
  const hcSocket = join(root, "r", "herdr-core", `${HC_SESSION}.sock`);
  const homeDir = join(root, "h");
  const binDir = join(root, "bin");
  const daemonLog = join(root, "daemon.out");

  const claudeWorkDir = join(root, "w-claude");
  const codexWorkDir = join(root, "w-codex");
  const agyWorkDir = join(root, "w-agy");
  const piWorkDir = join(root, "w-pi");

  for (const dir of [
    paseoHome,
    homeDir,
    binDir,
    claudeWorkDir,
    codexWorkDir,
    agyWorkDir,
    piWorkDir,
    join(root, "r", "herdr-core"),
    join(root, "s"),
    join(root, "c", "herdr-core"),
    join(root, "d"),
    join(root, "k"),
  ]) {
    await mkdir(dir, { recursive: true });
  }

  await writeFile(join(root, "c", "herdr-core", "config.toml"), 'notes = false\nshell = ["/bin/sh"]\n', "utf8");
  const rexStubPath = await writeRexUnreachableStub(binDir);
  await writeIsolatedDaemonConfig(paseoHome);

  // Seed isolated Claude config (pre-trust claudeWorkDir, onboarding done).
  const claudeAuth = resolveHostClaudeAuth();
  const claudeDir = join(homeDir, ".claude");
  await mkdir(claudeDir, { recursive: true });
  await writeFile(
    join(claudeDir, ".claude.json"),
    `${JSON.stringify(
      {
        hasCompletedOnboarding: true,
        ...(claudeAuth?.apiKey
          ? { customApiKeyResponses: { approved: [claudeAuth.apiKey.slice(-20)], rejected: [] } }
          : {}),
        projects: {
          [claudeWorkDir]: {
            hasTrustDialogAccepted: true,
            allowedTools: [],
          },
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  await writeFile(
    join(claudeDir, "settings.json"),
    `${JSON.stringify(
      {
        model: options?.claudeModel ?? "haiku",
        effortLevel: "low",
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  // Seed isolated Codex config + auth.json + models_cache.json (with refresh writeback tracking).
  const codexDir = join(homeDir, ".codex");
  await mkdir(codexDir, { recursive: true });
  let originalCodexAuth: string | null = null;
  const hostCodexDir = dirname(hostCodexAuthPath());
  const hostCodexAuth = hostCodexAuthPath();
  if (existsSync(hostCodexAuth)) {
    originalCodexAuth = await readFile(hostCodexAuth, "utf8");
    await writeFile(join(codexDir, "auth.json"), originalCodexAuth, { mode: 0o600 });
  } else if (process.env.OPENAI_API_KEY) {
    await writeFile(
      join(codexDir, "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: process.env.OPENAI_API_KEY }),
      { mode: 0o600 },
    );
  }
  const hostModelsCache = join(hostCodexDir, "models_cache.json");
  if (existsSync(hostModelsCache)) {
    await writeFile(join(codexDir, "models_cache.json"), await readFile(hostModelsCache, "utf8"), "utf8");
  }
  await writeFile(
    join(codexDir, "config.toml"),
    [
      "check_for_update_on_startup = false",
      `model = ${JSON.stringify(options?.codexModel ?? "gpt-6-luna")}`,
      'model_reasoning_effort = "low"',
      "",
      `[projects.${JSON.stringify(codexWorkDir)}]`,
      'trust_level = "trusted"',
      "",
    ].join("\n"),
    "utf8",
  );

  // Seed isolated Pi config dirs (one for companion mode, one without extensions for degraded backend mode).
  const piAgentDir = join(homeDir, ".pi", "agent");
  const piNoCompanionDir = join(homeDir, ".pi", "agent-no-companion");
  const hostPiAuth = hostPiAuthPath();
  const hostPiModels = hostPiModelsPath();
  const piSettingsJson = `${JSON.stringify(
    {
      quietStartup: false,
      compaction: { keepRecentTokens: 1 },
      ...(options?.piDefaultModel ? { defaultModel: options.piDefaultModel } : {}),
    },
    null,
    2,
  )}\n`;
  for (const dir of [piAgentDir, piNoCompanionDir]) {
    const piBinDir = join(dir, "bin");
    await mkdir(piBinDir, { recursive: true });
    for (const tool of ["fd", "rg"]) {
      const toolPath = join(piBinDir, tool);
      await writeFile(toolPath, "#!/bin/sh\nexit 0\n", "utf8");
      await chmod(toolPath, 0o755);
    }
    if (existsSync(hostPiAuth)) {
      await writeFile(join(dir, "auth.json"), await readFile(hostPiAuth, "utf8"), { mode: 0o600 });
    }
    if (existsSync(hostPiModels)) {
      await writeFile(join(dir, "models.json"), await readFile(hostPiModels, "utf8"), { mode: 0o600 });
    }
    await writeFile(join(dir, "settings.json"), piSettingsJson, "utf8");
  }

  // Build isolated environment.
  const baseEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (LEAKY_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
    if (key === "VITEST" || key.startsWith("VITEST_") || key === "NODE_ENV") continue;
    baseEnv[key] = value;
  }
  const currentPath = baseEnv.PATH ?? "/usr/bin:/bin";
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    PATH: currentPath ? `${binDir}${delimiter}${currentPath}` : binDir,
    SHELL: "/bin/sh",
    TERM: "xterm-256color",
    PASEO_HOME: paseoHome,
    PASEO_LISTEN: socket,
    PASEO_RELAY_ENABLED: "false",
    HOME: homeDir,
    XDG_RUNTIME_DIR: join(root, "r"),
    XDG_STATE_HOME: join(root, "s"),
    XDG_CONFIG_HOME: join(root, "c"),
    XDG_DATA_HOME: join(root, "d"),
    XDG_CACHE_HOME: join(root, "k"),
    HC_SESSION,
    HC_SOCKET: hcSocket,
    CLAUDE_CONFIG_DIR: claudeDir,
    CODEX_HOME: codexDir,
    PI_CODING_AGENT_DIR: piAgentDir,
    ...(claudeAuth?.env ?? {}),
  };

  const trackedHcPids = new Set<number>();
  const hc = (args: string[]) => execFileAsync(HC_BIN, args, { env, timeout: 15_000 });

  async function recordHcPids(): Promise<void> {
    try {
      const { stdout } = await hc(["server", "status", "--json"]);
      const parsed = JSON.parse(stdout) as { pid?: number; holders?: Array<{ pid?: number }> };
      if (typeof parsed.pid === "number" && parsed.pid > 0) trackedHcPids.add(parsed.pid);
      for (const h of parsed.holders ?? []) {
        if (typeof h?.pid === "number" && h.pid > 0) trackedHcPids.add(h.pid);
      }
    } catch {
      // Server may not be running yet or already stopped.
    }
  }

  let daemon: ChildProcess | undefined;
  let client: DaemonClient | undefined;

  const teardown = async (): Promise<void> => {
    const problems: string[] = [];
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

    await recordHcPids();
    try {
      const { stdout } = await hc(["ls", "--json"]);
      const parsed = JSON.parse(stdout) as { terminals?: Array<{ address?: string; state?: string }> };
      for (const t of parsed.terminals ?? []) {
        if (typeof t?.address === "string" && t.address && t.state !== "finished") {
          await hc(["kill", t.address, "--json"]).catch(() => undefined);
        }
      }
    } catch {
      // Server may already be stopped.
    }

    await hc(["server", "stop", "--json"]).catch(() => undefined);
    const hcDeadline = Date.now() + 5_000;
    while (Date.now() < hcDeadline && [...trackedHcPids].some(pidAlive)) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const lingering = [...trackedHcPids].filter(pidAlive);
    if (lingering.length > 0) {
      problems.push(`herdr-core processes survived server stop: ${lingering.join(", ")}`);
      for (const pid of lingering) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
    }

    // Write back refreshed Codex auth.json if rotated mid-run and host file is still unchanged.
    if (originalCodexAuth !== null) {
      const isolated = await readFile(join(codexDir, "auth.json"), "utf8").catch(() => null);
      if (isolated && isolated !== originalCodexAuth) {
        const hostNow = await readFile(hostCodexAuth, "utf8").catch(() => null);
        if (hostNow === originalCodexAuth) {
          const tmp = `${hostCodexAuth}.pmx-slash-${process.pid}`;
          await writeFile(tmp, isolated, { mode: 0o600 });
          await chmod(tmp, 0o600);
          await execFileAsync("mv", ["-f", tmp, hostCodexAuth]).catch(() => undefined);
        }
      }
    }

    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    if (existsSync(root)) problems.push(`sandbox ${root} was not removed`);

    const hostAgyAfter = readHostAgySettingsFingerprint();
    if (
      hostAgyBefore.exists !== hostAgyAfter.exists ||
      hostAgyBefore.size !== hostAgyAfter.size ||
      hostAgyBefore.sha256 !== hostAgyAfter.sha256 ||
      Math.abs(hostAgyBefore.mtimeMs - hostAgyAfter.mtimeMs) > 1
    ) {
      problems.push("host ~/.gemini/antigravity-cli/settings.json was mutated during test run");
    }

    if (problems.length > 0) throw new Error(problems.join("; "));
  };

  try {
    // 1. Start isolated herdr-core daemon.
    const { stdout: hcStartOut } = await hc(["server", "start", "--json"]);
    const started = JSON.parse(hcStartOut) as { pid?: number };
    if (typeof started.pid === "number" && started.pid > 0) trackedHcPids.add(started.pid);
    if (!existsSync(hcSocket)) {
      throw new Error(`herdr-core socket was not created at ${hcSocket}`);
    }

    // 2. Start isolated paseo daemon.
    const out = openSync(daemonLog, "a");
    daemon = spawn("paseo", ["daemon", "run", "--home", paseoHome], {
      env,
      cwd: root,
      stdio: ["ignore", out, out],
      detached: true,
    });
    closeSync(out);
    let exited: string | null = null;
    daemon.once("exit", (code, signal) => {
      exited = `code=${code} signal=${signal}`;
    });
    await waitFor(
      "paseo daemon socket",
      () => {
        if (exited) throw new Error(`paseo daemon exited early (${exited})`);
        return existsSync(socket) ? true : undefined;
      },
      60_000,
    ).catch(async (error) => {
      throw new Error(`${(error as Error).message}\n${await readFile(daemonLog, "utf8").catch(() => "")}`);
    });

    client = createHostClient(`unix://${socket}`, { clientId: "paseo-mux-real-cli-slash", clientType: "cli" });
    const connectedClient = client;
    await waitFor("paseo daemon connection", async () => {
      await connectedClient.connect();
      return true;
    });

    // 3. Stage plugin without node_modules and install.
    const staged = join(root, "plugin-src");
    await cp(PLUGIN_DIR, staged, { recursive: true, filter: (src) => basename(src) !== "node_modules" });
    const installed = await connectedClient.installDirectoryPlugin(staged);
    if (installed.status !== "running" || installed.error) {
      throw new Error(`plugin install failed: ${JSON.stringify(installed)}`);
    }

    const invoke = (method: string, input: unknown) => connectedClient.invokePluginRpc(PLUGIN_ID, method, input);
    const call = async <I extends ZodType, O extends ZodType>(
      contract: PluginRpcContract<I, O>,
      input: z.input<I>,
    ): Promise<z.output<O>> =>
      contract.output.parse(await invoke(contract.name, contract.input.parse(input))) as z.output<O>;

    // Pin backendMode to herdr-core and stub rexBin.
    const read = (await invoke(`settings.${SETTINGS_ID}.read`, {})) as {
      revision: string;
      values: Record<string, unknown>;
    };
    const saved = (await invoke(`settings.${SETTINGS_ID}.write`, {
      revision: read.revision,
      values: {
        ...read.values,
        backendMode: "herdr-core",
        defaultLaunchBackend: "herdr-core",
        rexBin: rexStubPath,
      },
    })) as { status: string };
    if (saved.status !== "saved") {
      throw new Error(`failed to save mux settings: ${JSON.stringify(saved)}`);
    }

    await waitFor("mux providers registered", async () => {
      const snap = await connectedClient.getProvidersSnapshot();
      const ids = snap.entries.map((e) => String(e.provider));
      return ["mux-claude", "mux-codex", "mux-pi", "mux-agy"].every((id) => ids.includes(id)) ? ids : undefined;
    });

    const readScreen = async (address: string): Promise<string> => {
      const { stdout } = await hc(["read", address, "--lines", "0"]);
      return stdout;
    };

    const typeDraft = async (address: string, text: string): Promise<void> => {
      const keys = [...text].map((ch) => (ch === " " ? "space" : ch));
      await hc(["keys", address, ...keys]);
    };

    const sendHcLine = async (address: string, text: string): Promise<void> => {
      await hc(["send", address, text]);
    };

    const spawnHcAgent = async (
      cwd: string,
      argv: string[],
      extraEnv?: Record<string, string>,
    ): Promise<{ address: string; terminalId: string }> => {
      const fullArgv =
        extraEnv && Object.keys(extraEnv).length > 0
          ? ["env", ...Object.entries(extraEnv).map(([k, v]) => `${k}=${v}`), ...argv]
          : argv;
      const { stdout } = await hc(["run", "--bg", "--json", "--cwd", cwd, "--", ...fullArgv]);
      const parsed = JSON.parse(stdout) as { address?: string; terminal?: { address?: string } };
      const address = parsed.address ?? parsed.terminal?.address;
      if (!address) {
        throw new Error(`hc run did not return terminal address: ${stdout}`);
      }
      await recordHcPids();
      return { address, terminalId: `hc:${address}` };
    };

    const killHcTerminal = async (address: string): Promise<void> => {
      await hc(["kill", address, "--json"]).catch(() => undefined);
    };

    const bindPaseoChat = async (provider: string, cwd: string, terminalId: string, title?: string): Promise<string> => {
      const created = await connectedClient.createAgent({
        provider,
        cwd,
        ...(title ? { title } : {}),
        providerOptions: {
          [MUX_BIND_OPTION]: { terminalId, paneId: terminalId },
        },
      });
      return created.id;
    };

    const unbindPaseoChat = async (agentId: string, terminalId?: string): Promise<void> => {
      if (terminalId) {
        await call(muxPaneCloseRpc, { terminalId, paneId: terminalId, archiveChat: true }).catch(() => undefined);
      }
      await connectedClient.deleteAgent(agentId).catch(() => undefined);
    };

    let msgSeq = 0;
    const sendViaPaseo = async (agentId: string, text: string): Promise<SendViaPaseoResult> => {
      const logsBefore = await connectedClient.getPluginLogs(PLUGIN_ID).catch(() => []);
      const cursor = logsBefore.length;
      const messageId = `slash-${++msgSeq}-${Date.now()}`;
      try {
        await connectedClient.sendMessage(agentId, text, { messageId });
        return { delivery: "accepted", code: null, reason: null, message: null };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await new Promise((r) => setTimeout(r, 150));
        const logsAfter = await connectedClient.getPluginLogs(PLUGIN_ID).catch(() => []);
        const recent = logsAfter.slice(cursor).reverse();
        const promptLog = recent.find((entry) => /delivery_(?:failed|uncertain)/.test(entry.message));
        const codeMatch = promptLog?.message.match(/\bcode=([a-z0-9_.-]+)/i);
        const reasonMatch = promptLog?.message.match(/\breason=([a-z0-9_.-]+)/i);
        const code = codeMatch?.[1] ?? null;
        const reason = reasonMatch?.[1] ?? null;
        let delivery: DeliveryClassification = "rejected";
        if (code === "written_not_submitted" || /sitting in the terminal input, unsent/i.test(message)) {
          delivery = "written_not_submitted";
        } else if (code === "delivery_uncertain" || /uncertain|may have been sent|did not confirm/i.test(message)) {
          delivery = "uncertain";
        } else if (code === "not_written") {
          delivery = "rejected";
        }
        return { delivery, code, reason, message };
      }
    };

    const inspectPaseoState = async (agentId: string, terminalId: string): Promise<PaseoStateSnapshot> => {
      const [agentSnap, timeline, overview] = await Promise.all([
        connectedClient.fetchAgent(agentId),
        connectedClient.fetchAgentTimeline(agentId),
        call(muxOverviewRpc, {}),
      ]);
      const notices = extractNotices(agentSnap);
      const overviewAgent = overview.workspaces
        .flatMap((w) => w.tabs.flatMap((t) => t.agents))
        .find((a) => a.terminalId === terminalId);
      return {
        status: extractAgentStatus(agentSnap),
        terminalOverlay: deriveOverlayState(notices),
        notices,
        timelineTexts: extractTimelineTexts(timeline),
        model: extractAgentModel(agentSnap),
        overviewAgent,
      };
    };

    const saveScreen = async (
      agent: string,
      caseId: string,
      label: string,
      screen: string,
      extra?: Record<string, unknown>,
    ): Promise<string> => {
      const safe = `${agent}-${caseId}-${label}`.replace(/[^a-z0-9_.-]+/gi, "_");
      const outPath = join(screensDir, `${safe}.txt`);
      const header = extra ? `--- META ---\n${JSON.stringify(extra, null, 2)}\n--- SCREEN ---\n` : "";
      await writeFile(outPath, `${header}${screen}\n`, "utf8");
      return outPath;
    };

    return {
      root,
      screensDir,
      homeDir,
      paseoHome,
      hcSocket,
      env,
      client: connectedClient,
      hostHome,
      claudeWorkDir,
      codexWorkDir,
      agyWorkDir,
      piWorkDir,
      piAgentDir,
      piNoCompanionDir,
      invoke,
      call,
      hc,
      readScreen,
      typeDraft,
      sendHcLine,
      spawnHcAgent,
      killHcTerminal,
      bindPaseoChat,
      unbindPaseoChat,
      sendViaPaseo,
      inspectPaseoState,
      saveScreen,
      teardown,
    };
  } catch (error) {
    await teardown().catch(() => undefined);
    throw error;
  }
}
