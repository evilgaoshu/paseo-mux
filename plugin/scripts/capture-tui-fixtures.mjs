#!/usr/bin/env node
// Capture real agent TUI screens (Claude Code, Codex, Pi, Antigravity) inside an isolated temporary
// tmux server for fixture-based regression testing and upstream UI drift detection.
//
// Safe by default: never touches the user's tmux server, never mutates user config dirs, and never
// sends paid LLM prompts unless `--include-prompts` is explicitly supplied.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_OUT_DIR = path.resolve(SCRIPT_DIR, "..", "test", "fixtures", "tui");
export const SUPPORTED_AGENTS = /** @type {const} */ (["claude", "codex", "pi", "agy"]);
export const DEFAULT_COLS = 120;
export const DEFAULT_ROWS = 40;
export const DEFAULT_TIMEOUT_MS = 12_000;

/**
 * @typedef {"claude" | "codex" | "pi" | "agy"} AgentId
 *
 * @typedef {{
 *   agents: AgentId[];
 *   outDir: string;
 *   diff: boolean;
 *   includePrompts: boolean;
 *   cols: number;
 *   rows: number;
 *   timeoutMs: number;
 *   tmuxBin: string;
 *   help: boolean;
 * }} CaptureCliOptions
 *
 * @typedef {{
 *   agent: AgentId;
 *   scenario: string;
 *   description: string;
 *   expectedStatus: "idle" | "working" | "blocked";
 *   expectedDialog: boolean;
 *   captureMode: "safe" | "prompts";
 *   isolatedConfig: boolean;
 *   gitInit?: boolean;
 *   argv: string[];
 *   setup?: (ctx: { cwd: string; configDir: string }) => Promise<void>;
 *   extraEnv?: (ctx: { cwd: string; configDir: string }) => Record<string, string>;
 *   interact?: (ctx: {
 *     sendKeys: (keys: string[]) => Promise<void>;
 *     sendText: (text: string) => Promise<void>;
 *     waitStable: (ms?: number) => Promise<string>;
 *     capture: () => Promise<string>;
 *   }) => Promise<string | null>;
 * }} ScenarioSpec
 *
 * @typedef {{
 *   cwd?: string;
 *   cwdParent?: string;
 *   home?: string;
 *   username?: string;
 *   hostname?: string;
 *   configDir?: string;
 *   extraSecrets?: readonly string[];
 * }} RedactContext
 *
 * @typedef {{
 *   identical: boolean;
 *   normalizedIdentical: boolean;
 *   changedLines: number;
 *   diffText: string;
 * }} ScreenDiffResult
 */

const USAGE = `Usage: node scripts/capture-tui-fixtures.mjs [options]

Capture real TUI screens from local agent CLIs in an isolated temporary tmux server.

Options:
  --agents <list>      Comma-separated agents: claude,codex,pi,agy (default: all)
  --out <dir>          Output directory (default: plugin/test/fixtures/tui)
  --diff               Re-capture into a temp dir and diff against checked-in fixtures
  --include-prompts    Opt-in: run interactive LLM-backed working/approval captures (default: off)
  --cols <n>           Terminal columns (default: ${DEFAULT_COLS})
  --rows <n>           Terminal rows (default: ${DEFAULT_ROWS})
  --timeout-ms <n>     Per-scenario settle timeout in ms (default: ${DEFAULT_TIMEOUT_MS})
  --tmux-bin <path>    Path to tmux binary (default: tmux)
  -h, --help           Show this help message
`;

/**
 * Parse CLI arguments for the TUI fixture capture script.
 * @param {readonly string[]} argv
 * @param {{ outDir?: string }} [defaults]
 * @returns {CaptureCliOptions}
 */
export function parseArgs(argv, defaults = {}) {
  /** @type {AgentId[]} */
  let agents = [...SUPPORTED_AGENTS];
  let outDir = defaults.outDir ?? DEFAULT_OUT_DIR;
  let diff = false;
  let includePrompts = false;
  let cols = DEFAULT_COLS;
  let rows = DEFAULT_ROWS;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let tmuxBin = "tmux";
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--diff") {
      diff = true;
    } else if (arg === "--include-prompts") {
      includePrompts = true;
    } else if (arg === "--agents") {
      const raw = argv[++i];
      if (!raw) throw new Error("--agents requires a comma-separated list");
      const parsed = raw
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      if (parsed.length === 0) throw new Error("--agents must specify at least one agent");
      /** @type {AgentId[]} */
      const validated = [];
      for (const item of parsed) {
        if (!SUPPORTED_AGENTS.includes(/** @type {AgentId} */ (item))) {
          throw new Error(`Unsupported agent "${item}". Supported: ${SUPPORTED_AGENTS.join(", ")}`);
        }
        const typed = /** @type {AgentId} */ (item);
        if (!validated.includes(typed)) validated.push(typed);
      }
      agents = validated;
    } else if (arg === "--out") {
      const raw = argv[++i];
      if (!raw) throw new Error("--out requires a directory path");
      outDir = path.resolve(raw);
    } else if (arg === "--cols") {
      const raw = Number.parseInt(argv[++i] ?? "", 10);
      if (!Number.isFinite(raw) || raw < 40 || raw > 400) throw new Error("--cols must be an integer between 40 and 400");
      cols = raw;
    } else if (arg === "--rows") {
      const raw = Number.parseInt(argv[++i] ?? "", 10);
      if (!Number.isFinite(raw) || raw < 12 || raw > 200) throw new Error("--rows must be an integer between 12 and 200");
      rows = raw;
    } else if (arg === "--timeout-ms") {
      const raw = Number.parseInt(argv[++i] ?? "", 10);
      if (!Number.isFinite(raw) || raw < 1000 || raw > 120_000) {
        throw new Error("--timeout-ms must be an integer between 1000 and 120000");
      }
      timeoutMs = raw;
    } else if (arg === "--tmux-bin") {
      const raw = argv[++i];
      if (!raw) throw new Error("--tmux-bin requires a path");
      tmuxBin = raw;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { agents, outDir, diff, includePrompts, cols, rows, timeoutMs, tmuxBin, help };
}

/**
 * Escape a string for literal RegExp matching.
 * @param {string} value
 * @returns {string}
 */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Strip trailing blank lines and trailing spaces per line, preserving internal spacing and line structure.
 * @param {string} text
 * @returns {string}
 */
export function trimCapturedScreen(text) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n").map((line) => line.replace(/[ \t]+$/g, ""));
  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

/**
 * Redact personal paths, usernames, hostnames, emails, API keys, and temp directories from captured TUI text.
 * Keeps realistic placeholder paths (e.g. `/tmp/pmx-workspace`) so TUI detectors and parsers see realistic shapes.
 *
 * @param {string} text
 * @param {RedactContext} [ctx]
 * @returns {{ text: string; redactions: string[] }}
 */
export function redactScreenText(text, ctx = {}) {
  let out = text.replace(/\r\n?/g, "\n");
  /** @type {Set<string>} */
  const redactions = new Set();

  /**
   * @param {RegExp} pattern
   * @param {string} replacement
   * @param {string} label
   */
  const apply = (pattern, replacement, label) => {
    const next = out.replace(pattern, replacement);
    if (next !== out) {
      redactions.add(label);
      out = next;
    }
  };

  if (ctx.cwd) {
    const variants = new Set([ctx.cwd, ctx.cwd.replace(/^\/private\/tmp\b/, "/tmp")]);
    for (const variant of variants) {
      if (variant) apply(new RegExp(escapeRegExp(variant), "g"), "/tmp/pmx-workspace", "temp_cwd");
    }
  }
  if (ctx.configDir) {
    const variants = new Set([ctx.configDir, ctx.configDir.replace(/^\/private\/tmp\b/, "/tmp")]);
    for (const variant of variants) {
      if (variant) apply(new RegExp(escapeRegExp(variant), "g"), "/tmp/pmx-config", "temp_config_dir");
    }
  }
  if (ctx.cwdParent) {
    const variants = new Set([ctx.cwdParent, ctx.cwdParent.replace(/^\/private\/tmp\b/, "/tmp")]);
    for (const variant of variants) {
      if (variant && variant !== "/tmp") {
        apply(new RegExp(escapeRegExp(variant), "g"), "/tmp", "temp_parent");
      }
    }
  }
  apply(/\/private\/tmp\/pmx-[A-Za-z0-9._-]+/g, "/tmp/pmx-workspace", "temp_path");
  apply(/\/tmp\/pmx-[A-Za-z0-9._-]+/g, "/tmp/pmx-workspace", "temp_path");
  apply(/\/private\/tmp\b/g, "/tmp", "private_tmp");

  if (ctx.home && ctx.home.length > 1) {
    apply(new RegExp(escapeRegExp(ctx.home), "g"), "/home/fixture-user", "home_dir");
  }
  apply(/\/(?:Users|home)\/[A-Za-z0-9._-]+/g, "/home/fixture-user", "user_home_path");

  if (ctx.extraSecrets) {
    for (const secret of ctx.extraSecrets) {
      if (secret && secret.length >= 6) {
        apply(new RegExp(escapeRegExp(secret), "g"), "<REDACTED_SECRET>", "explicit_secret");
      }
    }
  }

  // API keys / tokens / bearer headers
  apply(/\b(?:sk-ant-[A-Za-z0-9._-]{8,}|sk-[A-Za-z0-9._-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|AIza[0-9A-Za-z_-]{20,})\b/g, "<REDACTED_KEY>", "api_key");
  apply(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer <REDACTED_TOKEN>", "bearer_token");

  // Email addresses
  apply(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "user@example.test", "email");

  if (ctx.hostname && ctx.hostname.length >= 3) {
    const shortHost = ctx.hostname.split(".")[0] ?? "";
    apply(new RegExp(`\\b${escapeRegExp(ctx.hostname)}\\b`, "gi"), "fixture-host", "hostname");
    if (shortHost.length >= 4 && !/^(?:local|host|test|node|mac)$/i.test(shortHost)) {
      apply(new RegExp(`\\b${escapeRegExp(shortHost)}\\b`, "gi"), "fixture-host", "hostname");
    }
  }

  if (ctx.username && ctx.username.length >= 3 && !/^(?:root|user|admin|test)$/i.test(ctx.username)) {
    apply(new RegExp(`\\b${escapeRegExp(ctx.username)}\\b`, "g"), "fixture-user", "username");
  }

  return { text: trimCapturedScreen(out), redactions: [...redactions].sort() };
}

/**
 * Normalize volatile tokens (temp paths, UUIDs, ISO/clock timestamps, hex session IDs, trailing spaces)
 * so `--diff` focuses on structural TUI layout and prompt copy changes rather than ephemeral run noise.
 *
 * @param {string} text
 * @returns {string}
 */
export function normalizeScreenForDiff(text) {
  return trimCapturedScreen(text)
    .replace(/^\n+/, "")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<UUID>")
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<TIMESTAMP>")
    .replace(/\b\d{2}:\d{2}:\d{2}\b/g, "<TIME>")
    .replace(/\/(?:private\/)?tmp\/pmx-[A-Za-z0-9._-]+/g, "/tmp/pmx-workspace")
    .replace(/\/(?:Users|home)\/[A-Za-z0-9._-]+/g, "/home/fixture-user")
    .replace(/(?:\/opt\/homebrew|\/usr\/local|\/usr)\/[^\s]*\/@earendil-works\/pi-coding-agent\//g, "<PI_PKG>/")
    .replace(/\bv?\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?\b/g, "<VERSION>")
    .replace(/^❯[\s\u00a0]*(?:Try "[^"]*")?$/gm, "❯ <PROMPT>")
    .replace(/^(\s*⏸ [^\n]*?)\s+◐ [^\n]*$/gm, "$1")
    .replace(/^\s+◐ [^\n]*$/gm, "")
    .replace(/(?:^[ \u2800-\u28FF]*[\u2801-\u28FF][ \u2800-\u28FF]*\n){4,}/gm, "<SPLASH_ART>\n")
    .replace(
      /^  To get started, describe a task or try one of these commands:\n\n(?:  \/[a-z]+ - [^\n]+\n)+/gm,
      "<SPLASH_ART>\n",
    )
    .replace(/\n{3,}/g, "\n\n");
}

/**
 * Compute a concise unified line diff between an expected checked-in fixture screen and a newly captured screen.
 * @param {string} expectedText
 * @param {string} actualText
 * @param {{ label?: string }} [opts]
 * @returns {ScreenDiffResult}
 */
export function diffFixtureScreens(expectedText, actualText, opts = {}) {
  const normExpected = normalizeScreenForDiff(expectedText);
  const normActual = normalizeScreenForDiff(actualText);
  const identical = trimCapturedScreen(expectedText) === trimCapturedScreen(actualText);
  const normalizedIdentical = normExpected === normActual;
  if (normalizedIdentical) {
    return { identical, normalizedIdentical: true, changedLines: 0, diffText: "" };
  }

  const a = normExpected.split("\n");
  const b = normActual.split("\n");
  // Simple LCS-based line diff (screens are <= 40-100 lines, so O(N*M) is instant).
  const m = a.length;
  const n = b.length;
  /** @type {number[][]} */
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
  }

  /** @type {Array<{ op: " " | "-" | "+"; line: string }>} */
  const ops = [];
  let i = 0;
  let j = 0;
  let changedLines = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ op: " ", line: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ op: "-", line: a[i] });
      changedLines++;
      i++;
    } else {
      ops.push({ op: "+", line: b[j] });
      changedLines++;
      j++;
    }
  }
  while (i < m) {
    ops.push({ op: "-", line: a[i++] });
    changedLines++;
  }
  while (j < n) {
    ops.push({ op: "+", line: b[j++] });
    changedLines++;
  }

  const label = opts.label ?? "fixture";
  const header = [`--- expected/${label}`, `+++ actual/${label}`];
  /** @type {string[]} */
  const body = [];
  const context = 2;
  for (let idx = 0; idx < ops.length; idx++) {
    const nearChange = ops
      .slice(Math.max(0, idx - context), Math.min(ops.length, idx + context + 1))
      .some((entry) => entry.op !== " ");
    if (nearChange) {
      body.push(`${ops[idx].op}${ops[idx].line}`);
    }
  }

  return {
    identical,
    normalizedIdentical: false,
    changedLines,
    diffText: [...header, ...body].join("\n"),
  };
}

/**
 * Build the deterministic list of capture scenarios for the requested agents.
 * Safe scenarios never spend LLM tokens or mutate user config directories.
 *
 * @param {readonly AgentId[]} agents
 * @param {boolean} includePrompts
 * @returns {ScenarioSpec[]}
 */
export function buildScenarioSpecs(agents, includePrompts = false) {
  const placeholderAnthropicKey = "sk-ant-api03-fixture-placeholder-00000000000000000000";
  const placeholderOpenAiKey = "sk-fixture-placeholder-not-real-00000000000000000000";
  /** @type {ScenarioSpec[]} */
  const specs = [];

  for (const agent of agents) {
    if (agent === "claude") {
      specs.push({
        agent: "claude",
        scenario: "trust-prompt",
        description: "Workspace trust confirmation dialog on startup in an untrusted folder (isolated CLAUDE_CONFIG_DIR)",
        expectedStatus: "blocked",
        expectedDialog: true,
        captureMode: "safe",
        isolatedConfig: true,
        argv: ["claude", "--bare"],
        extraEnv: ({ configDir }) => ({
          CLAUDE_CONFIG_DIR: configDir,
          ANTHROPIC_API_KEY: placeholderAnthropicKey,
        }),
        setup: async ({ configDir }) => {
          await fsp.writeFile(
            path.join(configDir, ".claude.json"),
            JSON.stringify({
              hasCompletedOnboarding: true,
              customApiKeyResponses: { approved: [placeholderAnthropicKey.slice(-20)], rejected: [] },
            }),
          );
        },
      });
      specs.push({
        agent: "claude",
        scenario: "idle",
        description: "Idle startup prompt in a pre-trusted isolated temp folder (isolated CLAUDE_CONFIG_DIR, no API calls)",
        expectedStatus: "idle",
        expectedDialog: false,
        captureMode: "safe",
        isolatedConfig: true,
        argv: ["claude", "--bare"],
        extraEnv: ({ configDir }) => ({
          CLAUDE_CONFIG_DIR: configDir,
          ANTHROPIC_API_KEY: placeholderAnthropicKey,
        }),
        setup: async ({ cwd, configDir }) => {
          await fsp.writeFile(
            path.join(configDir, ".claude.json"),
            JSON.stringify({
              hasCompletedOnboarding: true,
              customApiKeyResponses: { approved: [placeholderAnthropicKey.slice(-20)], rejected: [] },
              projects: { [cwd]: { hasTrustDialogAccepted: true } },
            }),
          );
        },
      });
      if (includePrompts) {
        specs.push({
          agent: "claude",
          scenario: "approval-bash",
          description: "Opt-in LLM-backed Bash tool approval dialog (requires valid Claude auth in host env)",
          expectedStatus: "blocked",
          expectedDialog: true,
          captureMode: "prompts",
          isolatedConfig: false,
          argv: ["claude", "--permission-mode", "default"],
          interact: async ({ sendText, sendKeys, waitStable, capture }) => {
            await waitStable(4000);
            // Accept trust only if shown? No — opt-in prompt capture expects trusted cwd or interactive run.
            await sendText("Run the exact bash command `echo PASEO_TUI_FIXTURE` and wait for approval.");
            await sendKeys(["Enter"]);
            const deadline = Date.now() + 20_000;
            while (Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 300));
              const screen = await capture();
              if (/do you want to proceed|allow|1\.\s*yes/i.test(screen)) {
                await sendKeys(["Escape"]);
                return screen;
              }
            }
            return null;
          },
        });
      }
    } else if (agent === "codex") {
      specs.push({
        agent: "codex",
        scenario: "trust-prompt",
        description: "Workspace trust confirmation dialog on startup in an untrusted git repo (isolated CODEX_HOME)",
        expectedStatus: "blocked",
        expectedDialog: true,
        captureMode: "safe",
        isolatedConfig: true,
        gitInit: true,
        argv: ["codex", "-c", 'approval_policy="on-request"'],
        extraEnv: ({ configDir }) => ({
          CODEX_HOME: configDir,
          OPENAI_API_KEY: placeholderOpenAiKey,
        }),
        setup: async ({ configDir }) => {
          await fsp.writeFile(path.join(configDir, "auth.json"), JSON.stringify({ OPENAI_API_KEY: placeholderOpenAiKey }));
        },
      });
      specs.push({
        agent: "codex",
        scenario: "idle",
        description: "Idle startup screen in a clean non-git temp folder (isolated CODEX_HOME, no API calls)",
        expectedStatus: "idle",
        expectedDialog: false,
        captureMode: "safe",
        isolatedConfig: true,
        gitInit: false,
        argv: ["codex", "-c", 'approval_policy="on-request"'],
        extraEnv: ({ configDir }) => ({
          CODEX_HOME: configDir,
          OPENAI_API_KEY: placeholderOpenAiKey,
        }),
        setup: async ({ configDir }) => {
          await fsp.writeFile(path.join(configDir, "auth.json"), JSON.stringify({ OPENAI_API_KEY: placeholderOpenAiKey }));
        },
      });
      if (includePrompts) {
        specs.push({
          agent: "codex",
          scenario: "approval-command",
          description: "Opt-in LLM-backed shell command approval dialog (requires valid Codex auth in host env)",
          expectedStatus: "blocked",
          expectedDialog: true,
          captureMode: "prompts",
          isolatedConfig: false,
          argv: ["codex", "-c", 'approval_policy="on-request"'],
          interact: async ({ sendText, sendKeys, waitStable, capture }) => {
            await waitStable(4000);
            await sendText("Run `echo PASEO_TUI_FIXTURE` using the shell tool.");
            await sendKeys(["Enter"]);
            const deadline = Date.now() + 20_000;
            while (Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 300));
              const screen = await capture();
              if (/would you like to run|yes,\s*proceed|approve this command/i.test(screen)) {
                await sendKeys(["Escape"]);
                return screen;
              }
            }
            return null;
          },
        });
      }
    } else if (agent === "pi") {
      /** @param {string} configDir */
      const seedPiTools = async (configDir) => {
        const binDir = path.join(configDir, "bin");
        await fsp.mkdir(binDir, { recursive: true });
        for (const tool of ["fd", "rg"]) {
          const toolPath = path.join(binDir, tool);
          await fsp.writeFile(toolPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        }
      };

      specs.push({
        agent: "pi",
        scenario: "idle",
        description: "Idle startup screen with ephemeral session and isolated --agent-dir (no extensions/skills/MCP)",
        expectedStatus: "idle",
        expectedDialog: false,
        captureMode: "safe",
        isolatedConfig: true,
        argv: [
          "pi",
          "--no-session",
          "--no-extensions",
          "--no-skills",
          "--no-prompt-templates",
          "--no-themes",
          "--no-mcp",
          "--no-context-files",
          "--agent-dir",
          "__CONFIG_DIR__",
        ],
        setup: async ({ configDir }) => {
          await seedPiTools(configDir);
        },
      });
      specs.push({
        agent: "pi",
        scenario: "trust-prompt",
        description: "Project-local .pi folder trust confirmation dialog on startup (isolated --agent-dir)",
        expectedStatus: "blocked",
        expectedDialog: true,
        captureMode: "safe",
        isolatedConfig: true,
        argv: ["pi", "--no-session", "--agent-dir", "__CONFIG_DIR__"],
        setup: async ({ cwd, configDir }) => {
          await seedPiTools(configDir);
          await fsp.mkdir(path.join(cwd, ".pi"), { recursive: true });
          await fsp.writeFile(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ quietStartup: false }));
        },
      });
      if (includePrompts) {
        specs.push({
          agent: "pi",
          scenario: "working",
          description: "Opt-in LLM-backed working spinner screen (requires valid Pi auth in host env)",
          expectedStatus: "working",
          expectedDialog: false,
          captureMode: "prompts",
          isolatedConfig: false,
          argv: ["pi", "--no-session"],
          interact: async ({ sendText, sendKeys, waitStable, capture }) => {
            await waitStable(4000);
            await sendText("Count slowly from 1 to 20 with one sentence each.");
            await sendKeys(["Enter"]);
            const deadline = Date.now() + 10_000;
            while (Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 200));
              const screen = await capture();
              if (/[\u2801-\u28FF]/.test(screen) || /escape to cancel|esc to cancel/i.test(screen)) {
                await sendKeys(["Escape"]);
                return screen;
              }
            }
            return null;
          },
        });
      }
    } else if (agent === "agy") {
      specs.push({
        agent: "agy",
        scenario: "trust-prompt",
        description: "Workspace trust confirmation dialog on startup in an untrusted folder (never confirmed; host config untouched)",
        expectedStatus: "blocked",
        expectedDialog: true,
        captureMode: "safe",
        isolatedConfig: false,
        argv: ["agy"],
      });
      specs.push({
        agent: "agy",
        scenario: "login-prompt",
        description: "Unauthenticated login method selector menu in an isolated HOME",
        expectedStatus: "blocked",
        expectedDialog: false,
        captureMode: "safe",
        isolatedConfig: true,
        argv: ["agy"],
        extraEnv: ({ configDir }) => ({
          HOME: configDir,
        }),
      });
      if (includePrompts) {
        specs.push({
          agent: "agy",
          scenario: "approval-command",
          description: "Opt-in LLM-backed command approval prompt (requires signed-in agy CLI)",
          expectedStatus: "blocked",
          expectedDialog: true,
          captureMode: "prompts",
          isolatedConfig: false,
          argv: ["agy"],
          interact: async ({ sendText, sendKeys, waitStable, capture }) => {
            await waitStable(4000);
            await sendText("Run `echo PASEO_TUI_FIXTURE` in the terminal.");
            await sendKeys(["Enter"]);
            const deadline = Date.now() + 20_000;
            while (Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 300));
              const screen = await capture();
              if (/requesting permission|tab amend|esc skip/i.test(screen)) {
                await sendKeys(["Escape"]);
                return screen;
              }
            }
            return null;
          },
        });
      }
    }
  }

  return specs;
}

/**
 * Query a binary's `--version` (or `-V`) string safely, closing stdin immediately so CLIs like `agy` never hang.
 * @param {string} bin
 * @param {string[]} [args]
 * @returns {Promise<string | null>}
 */
async function probeVersion(bin, args = ["--version"]) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    /** @param {string | null} value */
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(null);
    }, 5000);
    timer.unref?.();
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      if (stdout.length < 16_384) stdout += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 16_384) stderr += chunk;
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (code !== 0) {
        finish(null);
        return;
      }
      const text = (stdout || stderr || "").trim().split("\n")[0]?.trim() ?? "";
      finish(text || null);
    });
  });
}

/**
 * Capture a single scenario in a dedicated isolated temporary tmux server.
 * Always kills the temporary tmux server and cleans up all temporary directories in `finally`.
 *
 * @param {ScenarioSpec} spec
 * @param {{ cols: number; rows: number; timeoutMs: number; tmuxBin: string }} opts
 * @returns {Promise<{
 *   screenText: string;
 *   redactions: string[];
 *   paneDead: boolean;
 *   captureArgs: string[];
 *   resolvedArgv: string[];
 * }>}
 */
async function captureScenarioInIsolatedTmux(spec, opts) {
  // Keep TMUX_TMPDIR short under /tmp so macOS's 104-byte Unix socket path limit is never exceeded.
  const tmuxTmpDir = await fsp.realpath(await fsp.mkdtemp("/tmp/pmx-tui-"));
  const cwd = await fsp.realpath(await fsp.mkdtemp("/tmp/pmx-cwd-"));
  const configDir = await fsp.realpath(await fsp.mkdtemp("/tmp/pmx-cfg-"));

  /** @type {NodeJS.ProcessEnv} */
  const env = {
    ...process.env,
    TMUX_TMPDIR: tmuxTmpDir,
    TERM: "xterm-256color",
    ...(spec.extraEnv ? spec.extraEnv({ cwd, configDir }) : {}),
  };
  delete env.TMUX;

  const sessionName = "pmxcap";
  const targetPane = `${sessionName}:0.0`;
  const captureArgs = ["capture-pane", "-p", "-t", targetPane];
  const resolvedArgv = spec.argv.map((arg) => arg.replace("__CONFIG_DIR__", configDir).replace("__CWD__", cwd));

  /** @param {string[]} args */
  const runTmux = (args) =>
    execFileAsync(opts.tmuxBin, args, {
      env,
      encoding: "utf8",
      timeout: Math.max(opts.timeoutMs, 5000),
      maxBuffer: 4 * 1024 * 1024,
    });

  const capturePane = async () => {
    const { stdout } = await runTmux(captureArgs);
    return stdout;
  };

  /**
   * Poll until the pane output is non-empty and unchanged across consecutive samples.
   * @param {number} [ms]
   */
  const waitStable = async (ms = opts.timeoutMs) => {
    const intervalMs = 250;
    const steps = Math.max(4, Math.ceil(ms / intervalMs));
    let prev = "";
    let stableCount = 0;
    let last = "";
    for (let i = 0; i < steps; i++) {
      await new Promise((r) => setTimeout(r, intervalMs));
      last = await capturePane();
      if (last.trim().length > 0 && last === prev) {
        stableCount += 1;
        if (stableCount >= 5) break;
      } else {
        stableCount = 0;
        prev = last;
      }
    }
    return last;
  };

  try {
    if (spec.gitInit) {
      await execFileAsync("git", ["init", "-q"], { cwd, env, timeout: 5000 });
    }
    if (spec.setup) {
      await spec.setup({ cwd, configDir });
    }

    await runTmux([
      "new-session",
      "-d",
      "-s",
      sessionName,
      "-x",
      String(opts.cols),
      "-y",
      String(opts.rows),
      "-c",
      cwd,
      "--",
      ...resolvedArgv,
    ]);
    await runTmux(["set-option", "-p", "-t", targetPane, "remain-on-exit", "on"]).catch(() => undefined);

    let rawScreen = await waitStable(opts.timeoutMs);
    if (spec.interact) {
      const interacted = await spec.interact({
        sendKeys: async (keys) => {
          await runTmux(["send-keys", "-t", targetPane, ...keys]);
        },
        sendText: async (text) => {
          await runTmux(["send-keys", "-l", "-t", targetPane, "--", text]);
        },
        waitStable,
        capture: capturePane,
      });
      if (interacted !== null) rawScreen = interacted;
    }

    const { stdout: deadOut } = await runTmux(["display-message", "-p", "-t", targetPane, "#{pane_dead}"]);
    const paneDead = deadOut.trim() === "1";

    const userInfo = os.userInfo();
    const redacted = redactScreenText(rawScreen, {
      cwd,
      cwdParent: path.dirname(cwd),
      configDir,
      home: os.homedir(),
      username: userInfo.username,
      hostname: os.hostname(),
    });

    const sanitizedArgv = resolvedArgv.map((arg) =>
      arg === configDir ? "<CONFIG_DIR>" : arg === cwd ? "<CWD>" : arg,
    );

    return {
      screenText: redacted.text,
      redactions: redacted.redactions,
      paneDead,
      captureArgs: ["capture-pane", "-p"],
      resolvedArgv: sanitizedArgv,
    };
  } finally {
    await execFileAsync(opts.tmuxBin, ["kill-server"], { env, timeout: 5000 }).catch(() => undefined);
    // Give child processes inside the killed tmux server a brief moment to release temp config dirs.
    await new Promise((r) => setTimeout(r, 150));
    await fsp.rm(tmuxTmpDir, { recursive: true, force: true }).catch(() => undefined);
    await fsp.rm(cwd, { recursive: true, force: true }).catch(() => undefined);
    await fsp.rm(configDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Run capture into `targetDir` and return the captured manifest.
 * @param {CaptureCliOptions} opts
 * @param {string} targetDir
 */
async function runCaptureToDir(opts, targetDir) {
  const tmuxVersion = await probeVersion(opts.tmuxBin, ["-V"]);
  if (!tmuxVersion) {
    throw new Error(`tmux binary "${opts.tmuxBin}" not found or failed to execute`);
  }

  /** @type {Record<string, string | null>} */
  const cliVersions = {};
  for (const agent of opts.agents) {
    cliVersions[agent] = await probeVersion(agent, ["--version"]);
  }

  const specs = buildScenarioSpecs(opts.agents, opts.includePrompts);
  /** @type {Array<{ agent: AgentId; scenario: string; screenFile: string; metaFile: string; expectedStatus: string; expectedDialog: boolean; cliVersion: string | null }>} */
  const entries = [];

  await fsp.mkdir(targetDir, { recursive: true });

  for (const spec of specs) {
    const cliVersion = cliVersions[spec.agent];
    if (!cliVersion) {
      console.error(`[skip] ${spec.agent}/${spec.scenario}: binary "${spec.agent}" not found on PATH`);
      continue;
    }
    const captured = await captureScenarioInIsolatedTmux(spec, {
      cols: opts.cols,
      rows: opts.rows,
      timeoutMs: opts.timeoutMs,
      tmuxBin: opts.tmuxBin,
    });
    if (!captured.screenText.trim()) {
      throw new Error(`Captured empty screen for ${spec.agent}/${spec.scenario} (paneDead=${captured.paneDead})`);
    }

    const agentDir = path.join(targetDir, spec.agent);
    await fsp.mkdir(agentDir, { recursive: true });
    const screenFile = `${spec.agent}/${spec.scenario}.screen.txt`;
    const metaFile = `${spec.agent}/${spec.scenario}.meta.json`;
    const screenSha256 = createHash("sha256").update(captured.screenText).digest("hex");

    const meta = {
      schemaVersion: 1,
      agent: spec.agent,
      scenario: spec.scenario,
      description: spec.description,
      expectedStatus: spec.expectedStatus,
      expectedDialog: spec.expectedDialog,
      captureMode: spec.captureMode,
      isolatedConfig: spec.isolatedConfig,
      cliVersion,
      tmuxVersion,
      geometry: { cols: opts.cols, rows: opts.rows },
      captureArgs: captured.captureArgs,
      argv: captured.resolvedArgv,
      capturedAt: new Date().toISOString(),
      platform: process.platform,
      paneDead: captured.paneDead,
      redactions: captured.redactions,
      screenSha256,
    };

    await fsp.writeFile(path.join(targetDir, screenFile), captured.screenText, "utf8");
    await fsp.writeFile(path.join(targetDir, metaFile), `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    entries.push({
      agent: spec.agent,
      scenario: spec.scenario,
      screenFile,
      metaFile,
      expectedStatus: spec.expectedStatus,
      expectedDialog: spec.expectedDialog,
      cliVersion,
    });
    console.log(`[captured] ${spec.agent}/${spec.scenario} (${cliVersion}, ${captured.screenText.split("\n").length} lines)`);
  }

  const manifest = {
    schemaVersion: 1,
    tmuxVersion,
    geometry: { cols: opts.cols, rows: opts.rows },
    includePrompts: opts.includePrompts,
    capturedAt: new Date().toISOString(),
    fixtures: entries,
  };
  await fsp.writeFile(path.join(targetDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return manifest;
}

/**
 * CLI entrypoint.
 * @param {readonly string[]} argv
 * @returns {Promise<number>}
 */
export async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(USAGE);
    return 1;
  }

  if (opts.help) {
    console.log(USAGE);
    return 0;
  }

  if (!opts.diff) {
    await runCaptureToDir(opts, opts.outDir);
    return 0;
  }

  // --diff mode: re-capture into a temp dir and diff against checked-in fixtures in opts.outDir.
  const tmpOut = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "pmx-tui-diff-")));
  try {
    const freshManifest = await runCaptureToDir(opts, tmpOut);
    let driftCount = 0;
    for (const entry of freshManifest.fixtures) {
      const checkedInScreenPath = path.join(opts.outDir, entry.screenFile);
      const freshScreenPath = path.join(tmpOut, entry.screenFile);
      const freshScreen = await fsp.readFile(freshScreenPath, "utf8");
      if (!fs.existsSync(checkedInScreenPath)) {
        console.error(`[missing] checked-in fixture not found: ${entry.screenFile}`);
        driftCount += 1;
        continue;
      }
      const checkedInScreen = await fsp.readFile(checkedInScreenPath, "utf8");
      const diff = diffFixtureScreens(checkedInScreen, freshScreen, { label: entry.screenFile });
      if (!diff.normalizedIdentical) {
        console.error(`[drift] ${entry.screenFile} (${diff.changedLines} normalized lines changed):`);
        console.error(diff.diffText);
        driftCount += 1;
      } else {
        console.log(`[ok] ${entry.screenFile} matches checked-in fixture`);
      }
    }
    if (driftCount > 0) {
      console.error(`\nTUI fixture drift detected in ${driftCount} scenario(s).`);
      return 1;
    }
    console.log(`\nAll ${freshManifest.fixtures.length} TUI fixture(s) match checked-in screens.`);
    return 0;
  } finally {
    await fsp.rm(tmpOut, { recursive: true, force: true }).catch(() => undefined);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(error instanceof Error ? error.stack || error.message : String(error));
      process.exit(1);
    },
  );
}
