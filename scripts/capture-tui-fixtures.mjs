#!/usr/bin/env node
// Capture real agent TUI screens (Claude Code, Codex, Pi, Antigravity) inside an isolated temporary
// tmux server for fixture-based regression testing and upstream UI drift detection.
//
// Safe by default: never touches the user's tmux server, never mutates user config dirs, and never
// sends paid LLM prompts unless `--include-prompts` is explicitly supplied. Prompt captures also run in isolated
// config dirs; the only host file they may write is a Codex `auth.json` that Codex refreshed mid-capture.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_OUT_DIR = path.resolve(SCRIPT_DIR, "..", "plugin", "test", "fixtures", "tui");
export const SUPPORTED_AGENTS = /** @type {const} */ (["claude", "codex", "pi", "agy"]);
export const DEFAULT_COLS = 120;
export const DEFAULT_ROWS = 40;
export const DEFAULT_TIMEOUT_MS = 12_000;

/**
 * @typedef {"claude" | "codex" | "pi" | "agy"} AgentId
 *
 * @typedef {{
 *   agents: AgentId[];
 *   scenarios: string[] | null;
 *   outDir: string;
 *   diff: boolean;
 *   ansi: boolean;
 *   includePrompts: boolean;
 *   isolatedOnly: boolean;
 *   continueOnError: boolean;
 *   cols: number;
 *   rows: number;
 *   timeoutMs: number;
 *   tmuxBin: string;
 *   help: boolean;
 * }} CaptureCliOptions
 *
 * @typedef {{
 *   kind: "empty" | "draft" | "completion_menu" | "bash_mode" | "unknown";
 *   menuKind?: "slash" | "mention";
 *   text?: string;
 *   textPattern?: string;
 *   requireHighlightedSlash?: boolean;
 *   highlightedSlashIncludes?: string;
 *   alsoCheckStripped?: boolean;
 * }} ExpectedInputBoxSpec
 *
 * @typedef {{
 *   text: string;
 *   ok: boolean;
 *   reason?: "completion_menu" | "bash_mode" | "mismatch" | "unrecognised";
 *   stripAnsi: boolean;
 *   preBoxText?: string;
 * }} ExpectedVerifyPastedSpec
 *
 * @typedef {{
 *   kind: "approval";
 *   decision: "allow" | "deny";
 *   expectedOutcome: "approved" | "denied";
 *   expectedOptionScope: "persistent" | "once" | "deny";
 *   expectedSentKeys?: string[][];
 *   expectedFinalStatus?: "idle" | "blocked";
 * } | {
 *   kind: "nav_key_stability";
 *   navStepIndices: number[];
 * }} ExpectedReplaySpec
 *
 * @typedef {{
 *   agent: AgentId;
 *   scenario: string;
 *   kind: "static" | "sequence";
 *   reason: "cli_missing" | "capture_failed";
 *   message: string;
 * }} CaptureError
 *
 * @typedef {{
 *   agent: AgentId;
 *   scenario: string;
 *   description: string;
 *   expectedStatus: "idle" | "working" | "blocked";
 *   expectedDialog: boolean;
 *   expectedDialogKind?: "workspace_trust" | "tool_approval";
 *   expectedDialogInitialHighlight?: "allow" | "deny";
 *   windowStyle?: string;
 *   expectedInputBox?: ExpectedInputBoxSpec;
 *   expectedVerifyPasted?: ExpectedVerifyPastedSpec;
 *   captureMode: "safe" | "prompts";
 *   captureAnsi?: boolean;
 *   isolatedConfig: boolean;
 *   backend?: "tmux" | "herdr-core";
 *   auth?: string;
 *   captureOffsetMs?: number;
 *   gitInit?: boolean;
 *   cols?: number;
 *   rows?: number;
 *   input?: string;
 *   argv: string[];
 *   setup?: (ctx: { cwd: string; configDir: string }) => Promise<{ extraEnv?: Record<string, string> } | void>;
 *   extraEnv?: (ctx: { cwd: string; configDir: string }) => Record<string, string>;
 *   secrets?: () => string[];
 *   teardown?: (ctx: { cwd: string; configDir: string }) => Promise<void>;
 *   sessionGroup?: string;
 *   onlyWhenNamed?: boolean;
 *   prepareSession?: (ctx: InteractContext) => Promise<boolean>;
 *   finishSession?: (ctx: InteractContext) => Promise<void>;
 *   interact?: (ctx: InteractContext) => Promise<string | null>;
 * }} ScenarioSpec
 *
 * `cols` / `rows` override the CLI geometry for one scenario; `input` is a human-readable note of what was typed,
 * recorded in the meta. Scenarios sharing `sessionGroup` reuse one isolated tmux session when captured together.
 *
 * @typedef {{
 *   cwd: string;
 *   configDir: string;
 *   sendKeys: (keys: string[]) => Promise<void>;
 *   sendText: (text: string) => Promise<void>;
 *   pasteText: (text: string, bracketed?: boolean) => Promise<void>;
 *   resizeWindow: (cols: number, rows: number) => Promise<void>;
 *   sleep: (ms: number) => Promise<void>;
 *   waitStable: (ms?: number) => Promise<string>;
 *   waitFor: (pattern: RegExp, timeoutMs?: number) => Promise<string | null>;
 *   capture: () => Promise<string>;
 * }} InteractContext
 *
 * `sendText` types with `send-keys -l` (what the tmux backend does for single-line prompts); `pasteText` uses
 * `set-buffer` + `paste-buffer -p` (bracketed paste, what it does for multi-line prompts). Neither presses Enter.
 * `capture` returns the pane in the scenario's capture format; `waitFor` matches `pattern` against the
 * ANSI-stripped pane, lets it settle and returns the settled frame (or `null` on timeout).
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
 *   label: string;
 *   keys: string[];
 *   paste?: string;
 *   expectedStatus: "idle" | "working" | "blocked";
 *   expectedDialog: boolean;
 *   expectPaneDead?: boolean;
 *   waitFor?: RegExp;
 *   waitNotMatch?: RegExp;
 *   waitTimeoutMs?: number;
 *   settleMs?: number;
 * }} SequenceActionSpec
 *
 * @typedef {{
 *   agent: AgentId;
 *   scenario: string;
 *   description: string;
 *   captureMode: "safe" | "prompts";
 *   captureAnsi?: boolean;
 *   isolatedConfig: boolean;
 *   gitInit?: boolean;
 *   cols?: number;
 *   rows?: number;
 *   argv: string[];
 *   setup?: (ctx: { cwd: string; configDir: string }) => Promise<{ extraEnv?: Record<string, string> } | void>;
 *   extraEnv?: (ctx: { cwd: string; configDir: string }) => Record<string, string>;
 *   secrets?: () => string[];
 *   teardown?: (ctx: { cwd: string; configDir: string }) => Promise<void>;
 *   prepareInitial?: (ctx: InteractContext) => Promise<string | null>;
 *   initialExpectedStatus: "idle" | "working" | "blocked";
 *   initialExpectedDialog: boolean;
 *   initialWaitFor?: RegExp;
 *   actions: SequenceActionSpec[];
 *   expectedReplay?: ExpectedReplaySpec;
 * }} SequenceSpec
 *
 * @typedef {{
 *   index: number;
 *   label: string;
 *   keys: string[] | null;
 *   paste?: string;
 *   tmuxKeys: string[] | null;
 *   screenFile: string;
 *   screenSha256: string;
 *   expectedStatus: "idle" | "working" | "blocked";
 *   expectedDialog: boolean;
 *   paneDead: boolean;
 *   redactions: string[];
 * }} CapturedSequenceStepMeta
 *
 * @typedef {{
 *   identical: boolean;
 *   normalizedIdentical: boolean;
 *   changedLines: number;
 *   diffText: string;
 * }} ScreenDiffResult
 *
 * @typedef {{
 *   normalizedIdentical: boolean;
 *   changedSteps: number;
 *   diffText: string;
 * }} SequenceDiffResult
 */

const USAGE = `Usage: node scripts/capture-tui-fixtures.mjs [options]

Capture real TUI screens from local agent CLIs in an isolated temporary tmux server.

Safe-mode scenarios include \`input-*\` prompt-box screens (Claude Code, Codex) captured with \`capture-pane -e\`:
text is typed or pasted into the box but Enter is never pressed, and the agent runs with an isolated config dir
and a placeholder API key, so nothing can reach a model.

Options:
  --agents <list>      Comma-separated agents: claude,codex,pi,agy (default: all)
  --scenarios <list>   Comma-separated scenario names to capture (default: all for the chosen agents);
                       other checked-in manifest entries are kept
  --out <dir>          Output directory (default: plugin/test/fixtures/tui)
  --diff               Re-capture into a temp dir and diff against checked-in fixtures
  --ansi               Preserve ANSI escape sequences (tmux capture-pane -e -p) for all scenarios
  --include-prompts    Opt-in: run interactive LLM-backed working/approval captures (default: off)
  --isolated-only      Only run scenarios/sequences with isolatedConfig !== false
  --continue-on-error  Record missing CLIs / capture errors in manifest.json and continue capturing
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
  /** @type {string[] | null} */
  let scenarios = null;
  let outDir = defaults.outDir ?? DEFAULT_OUT_DIR;
  let diff = false;
  let ansi = false;
  let includePrompts = false;
  let isolatedOnly = false;
  let continueOnError = false;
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
    } else if (arg === "--ansi") {
      ansi = true;
    } else if (arg === "--include-prompts") {
      includePrompts = true;
    } else if (arg === "--isolated-only") {
      isolatedOnly = true;
    } else if (arg === "--continue-on-error") {
      continueOnError = true;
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
    } else if (arg === "--scenarios") {
      const raw = argv[++i];
      if (!raw) throw new Error("--scenarios requires a comma-separated list");
      const parsed = [...new Set(raw.split(",").map((s) => s.trim()).filter(Boolean))];
      if (parsed.length === 0) throw new Error("--scenarios must specify at least one scenario");
      scenarios = parsed;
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

  return {
    agents,
    scenarios,
    outDir,
    diff,
    ansi,
    includePrompts,
    isolatedOnly,
    continueOnError,
    cols,
    rows,
    timeoutMs,
    tmuxBin,
    help,
  };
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

const ANSI_ESCAPE_TOKEN_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-_]/g;

/**
 * Strip ANSI CSI/OSC/2-byte escape sequences from captured terminal output.
 * @param {string} text
 * @returns {string}
 */
export function stripAnsiEscapes(text) {
  return text.replace(ANSI_ESCAPE_TOKEN_RE, "");
}

/**
 * Index each visible character in an ANSI-escaped string to its `[rawStart, rawEnd)` offset in `raw`.
 * @param {string} raw
 * @returns {{ plain: string; rawStarts: number[]; rawEnds: number[] }}
 */
function indexVisibleChars(raw) {
  let plain = "";
  /** @type {number[]} */
  const rawStarts = [];
  /** @type {number[]} */
  const rawEnds = [];
  const escRe = new RegExp(ANSI_ESCAPE_TOKEN_RE.source, "g");
  let pos = 0;
  for (const match of raw.matchAll(escRe)) {
    const start = match.index ?? 0;
    for (let i = pos; i < start; i++) {
      plain += raw[i];
      rawStarts.push(i);
      rawEnds.push(i + 1);
    }
    pos = start + match[0].length;
  }
  for (let i = pos; i < raw.length; i++) {
    plain += raw[i];
    rawStarts.push(i);
    rawEnds.push(i + 1);
  }
  return { plain, rawStarts, rawEnds };
}

/**
 * Apply a literal replacement for regex matches against visible (ANSI-stripped) text while preserving
 * ANSI escape sequences surrounding and inside each replaced span. This prevents `\b` word-boundary
 * collisions with SGR final bytes (e.g. `\x1b[90muser@host`) and catches sensitive tokens split across
 * escape sequences.
 * @param {string} raw
 * @param {RegExp} pattern
 * @param {string} replacement
 * @returns {string}
 */
function replaceAcrossAnsi(raw, pattern, replacement) {
  if (!raw.includes("\x1b")) {
    return raw.replace(pattern, replacement);
  }
  const { plain, rawStarts, rawEnds } = indexVisibleChars(raw);
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  const globalRe = new RegExp(pattern.source, flags);
  /** @type {Array<{ start: number; end: number }>} */
  const matches = [];
  let match = globalRe.exec(plain);
  while (match !== null) {
    if (match[0].length > 0) {
      matches.push({ start: match.index, end: match.index + match[0].length });
    } else {
      globalRe.lastIndex += 1;
    }
    match = globalRe.exec(plain);
  }
  if (matches.length === 0) return raw;

  const escExtractRe = new RegExp(ANSI_ESCAPE_TOKEN_RE.source, "g");
  let out = "";
  let cursor = 0;
  for (const m of matches) {
    const rawStart = rawStarts[m.start];
    const rawEnd = rawEnds[m.end - 1];
    if (rawStart === undefined || rawEnd === undefined || rawStart < cursor) continue;
    out += raw.slice(cursor, rawStart);
    const replacedSlice = raw.slice(rawStart, rawEnd);
    const innerEscapes = (replacedSlice.match(escExtractRe) ?? []).join("");
    out += `${replacement}${innerEscapes}`;
    cursor = rawEnd;
  }
  out += raw.slice(cursor);
  return out;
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
    const next = replaceAcrossAnsi(out, pattern, replacement);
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
  // Claude Code's `/resume` picker names the project by the folder alone.
  const cwdName = ctx.cwd ? path.basename(ctx.cwd) : "";
  if (cwdName.startsWith("pmx-cwd-")) apply(new RegExp(escapeRegExp(cwdName), "g"), "pmx-workspace", "temp_cwd");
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

  // A host named after an agent/product (e.g. a box called `claude`) is not identifying, and redacting it would
  // rewrite the TUI's own branding ("Claude Code" -> "fixture-host Code").
  const productWordRe = /^(?:claude|codex|pi|agy|antigravity|anthropic|openai|gemini)$/i;
  if (ctx.hostname && ctx.hostname.length >= 3 && !productWordRe.test(ctx.hostname)) {
    const shortHost = ctx.hostname.split(".")[0] ?? "";
    apply(new RegExp(`\\b${escapeRegExp(ctx.hostname)}\\b`, "gi"), "fixture-host", "hostname");
    if (shortHost.length >= 4 && !/^(?:local|host|test|node|mac)$/i.test(shortHost) && !productWordRe.test(shortHost)) {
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
  return trimCapturedScreen(
    trimCapturedScreen(text)
      .replace(/^\n+/, "")
      .replace(/^Pane is dead \(status (\d+), [^)]+\)$/gm, "Pane is dead (status $1, <DATE>)")
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<UUID>")
      .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<TIMESTAMP>")
      .replace(/\b\d{2}:\d{2}:\d{2}\b/g, "<TIME>")
      .replace(/^[·✢✳✶✻✽]\s+[A-Z][A-Za-z]+ for \d+(?:\.\d+)?s(?:\s*·\s*done\s+\d{1,2}:\d{2}\s*[AP]M)?$/gm, "✻ <TURN_DONE>")
      .replace(/^(\s*Worked for )\d+(?:\.\d+)?s(\s*•\s*)\d{1,2}:\d{2}$/gm, "$1<DURATION>$2<TIME>")
      .replace(/^(\s*• Working \()\d+(?:\.\d+)?s(\s*•\s*esc to interrupt\))$/gm, "$1<DURATION>$2")
      // Session age and size in Claude Code's `/resume` picker.
      .replace(/\b\d+(?: seconds?| minutes?|s|m) ago\b/g, "<AGE>")
      .replace(/· \d+(?:\.\d+)?KB\b/g, "· <SIZE>")
      // Codex picks its tips at random.
      .replace(/^(\s*└ Tip: ).*(?:\n {4,}\S.*)*$/gm, "$1<TIP>")
      .replace(/\/(?:private\/)?tmp\/pmx-[A-Za-z0-9._-]+/g, "/tmp/pmx-workspace")
      .replace(/\/(?:Users|home)\/[A-Za-z0-9._-]+/g, "/home/fixture-user")
      .replace(/(?:\/opt\/homebrew|\/usr\/local|\/usr)\/[^\s]*\/@earendil-works\/pi-coding-agent\//g, "<PI_PKG>/")
      .replace(/\bv?\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?\b/g, "<VERSION>")
      .replace(/^❯[\s\u00a0]*(?:Try "[^"]*")?$/gm, "❯ <PROMPT>")
      .replace(/^[⏺●] (?=\S)/gm, "  ")
      .replace(/^(\s*⏸ [^\n]*?)\s+◐ [^\n]*$/gm, "$1")
      .replace(/^\s+◐ [^\n]*$/gm, "")
      .replace(/^\s{20,}(?:(?:auto|plan|accept-edits)\s*·\s*)?Gemini [^\n]*$/gm, "")
      .replace(/(?:^[ \u2800-\u28FF]*[\u2801-\u28FF][ \u2800-\u28FF]*\n){4,}/gm, "<SPLASH_ART>\n")
      .replace(
        /^ {2}To get started, describe a task or try one of these commands:\n\n(?: {2}\/[a-z]+ - [^\n]+\n)+/gm,
        "<SPLASH_ART>\n",
      )
      .replace(/\n{3,}/g, "\n\n"),
  );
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
 * Translate a canonical plugin key token (matching `server/tmux/pane-io.ts`) to a tmux `send-keys` key name.
 * @param {string} key
 * @returns {string}
 */
export function mapPluginKeyToTmux(key) {
  const trimmed = key.trim();
  const lower = trimmed.toLowerCase();
  switch (lower) {
    case "esc":
    case "escape":
      return "Escape";
    case "enter":
    case "return":
      return "Enter";
    case "tab":
      return "Tab";
    case "shift+tab":
      return "BTab";
    case "space":
      return "Space";
    case "backspace":
      return "BSpace";
    case "delete":
    case "del":
      return "DC";
    case "up":
      return "Up";
    case "down":
      return "Down";
    case "left":
      return "Left";
    case "right":
      return "Right";
    case "home":
      return "Home";
    case "end":
      return "End";
    case "pageup":
    case "pgup":
      return "PPage";
    case "pagedown":
    case "pgdn":
      return "NPage";
    case "minus":
      return "-";
    case "plus":
      return "+";
    default:
      return trimmed;
  }
}

/**
 * Diff two recorded interactive frame sequences step-by-step (keys + normalized screen per step).
 * @param {ReadonlyArray<{ label: string; keys: readonly string[] | null; screen: string }>} expectedSteps
 * @param {ReadonlyArray<{ label: string; keys: readonly string[] | null; screen: string }>} actualSteps
 * @param {{ label?: string }} [opts]
 * @returns {SequenceDiffResult}
 */
export function diffFixtureSequences(expectedSteps, actualSteps, opts = {}) {
  const baseLabel = opts.label ?? "sequence";
  /** @type {string[]} */
  const diffs = [];
  let changedSteps = 0;
  const maxLen = Math.max(expectedSteps.length, actualSteps.length);
  for (let i = 0; i < maxLen; i++) {
    const exp = expectedSteps[i];
    const act = actualSteps[i];
    const stepLabel = `${baseLabel}[${i}:${act?.label ?? exp?.label ?? "step"}]`;
    if (!exp || !act) {
      changedSteps += 1;
      diffs.push(
        `--- expected/${stepLabel}\n+++ actual/${stepLabel}\n${exp ? `-step ${exp.label} present` : "+step missing in expected"}\n${act ? `+step ${act.label} present` : "-step missing in actual"}`,
      );
      continue;
    }
    const expKeys = JSON.stringify(exp.keys);
    const actKeys = JSON.stringify(act.keys);
    const screenDiff = diffFixtureScreens(exp.screen, act.screen, { label: stepLabel });
    if (expKeys !== actKeys || !screenDiff.normalizedIdentical) {
      changedSteps += 1;
      const parts = [];
      if (expKeys !== actKeys) {
        parts.push(`--- expected/${stepLabel} keys\n+++ actual/${stepLabel} keys\n-${expKeys}\n+${actKeys}`);
      }
      if (!screenDiff.normalizedIdentical) {
        parts.push(screenDiff.diffText);
      }
      diffs.push(parts.join("\n"));
    }
  }
  return {
    normalizedIdentical: changedSteps === 0,
    changedSteps,
    diffText: diffs.join("\n\n"),
  };
}

/**
 * Collect every string value of length >= 16 from a parsed credential document, so the redactor can scrub them
 * verbatim if a TUI ever echoes one.
 * @param {unknown} value
 * @param {string[]} [out]
 * @returns {string[]}
 */
function collectCredentialStrings(value, out = []) {
  if (typeof value === "string") {
    if (value.length >= 16) out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectCredentialStrings(item, out);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) collectCredentialStrings(item, out);
  }
  return out;
}

/**
 * Resolve host Claude Code auth for opt-in prompt captures without copying any credential file into the isolated
 * `CLAUDE_CONFIG_DIR`: an `ANTHROPIC_API_KEY` from the environment, else a short-lived OAuth access token passed as
 * `CLAUDE_CODE_OAUTH_TOKEN` (from the environment or the host `.credentials.json`). The refresh token never leaves
 * the host config, so the isolated run cannot rotate it.
 * @returns {{ env: Record<string, string>; apiKey: string | null; auth: "api_key" | "oauth"; secrets: string[] } | null}
 */
function resolveHostClaudeAuth() {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (apiKey) return { env: { ANTHROPIC_API_KEY: apiKey }, apiKey, auth: "api_key", secrets: [apiKey] };
  const envToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  if (envToken) return { env: { CLAUDE_CODE_OAUTH_TOKEN: envToken }, apiKey: null, auth: "oauth", secrets: [envToken] };
  const hostConfigDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(hostConfigDir, "settings.json"), "utf8"));
    const sEnv = settings?.env;
    if (sEnv && typeof sEnv === "object" && typeof sEnv.ANTHROPIC_AUTH_TOKEN === "string" && sEnv.ANTHROPIC_AUTH_TOKEN) {
      /** @type {Record<string, string>} */
      const env = { ANTHROPIC_AUTH_TOKEN: sEnv.ANTHROPIC_AUTH_TOKEN };
      const secrets = [sEnv.ANTHROPIC_AUTH_TOKEN];
      for (const k of [
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL",
        "ANTHROPIC_DEFAULT_SONNET_MODEL",
        "ANTHROPIC_DEFAULT_OPUS_MODEL",
        "ANTHROPIC_SMALL_FAST_MODEL",
      ]) {
        if (typeof sEnv[k] === "string" && sEnv[k]) {
          env[k] = sEnv[k];
          if (k === "ANTHROPIC_BASE_URL") {
            secrets.push(sEnv[k]);
            try {
              const u = new URL(sEnv[k]);
              if (u.hostname) secrets.push(u.hostname);
            } catch {
              // ignore invalid URL
            }
          }
        }
      }
      return { env, apiKey: null, auth: "api_key", secrets };
    }
  } catch {
    // No readable settings.json env token: fall through to OAuth credentials.
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(hostConfigDir, ".credentials.json"), "utf8"));
    const oauth = parsed?.claudeAiOauth;
    const token = typeof oauth?.accessToken === "string" ? oauth.accessToken : null;
    const expiresAt = typeof oauth?.expiresAt === "number" ? oauth.expiresAt : null;
    // Leave a margin so the token cannot expire mid-capture (the isolated run must never need to refresh it).
    if (token && (expiresAt === null || expiresAt > Date.now() + 5 * 60_000)) {
      return { env: { CLAUDE_CODE_OAUTH_TOKEN: token }, apiKey: null, auth: "oauth", secrets: collectCredentialStrings(parsed) };
    }
  } catch {
    // No readable host credential file (e.g. macOS keychain): fall through.
  }
  return null;
}

/** @returns {string} */
function hostCodexAuthPath() {
  return path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "auth.json");
}

/**
 * Seed an isolated `CODEX_HOME` with the host Codex login for opt-in prompt captures. Codex rotates its ChatGPT
 * refresh token when it refreshes an expired access token, so `teardown` writes a refreshed `auth.json` back to the
 * host (only when the isolated copy changed and the host file is still byte-identical to what was copied), keeping
 * the host login valid. Nothing else from the host `CODEX_HOME` is copied.
 */
function createHostCodexAuthSeed() {
  /** @type {string | null} */
  let original = null;
  return {
    /** @returns {string[]} */
    secrets: () => {
      const apiKey = process.env.OPENAI_API_KEY;
      try {
        const out = collectCredentialStrings(JSON.parse(fs.readFileSync(hostCodexAuthPath(), "utf8")));
        return apiKey ? [...out, apiKey] : out;
      } catch {
        return apiKey ? [apiKey] : [];
      }
    },
    /** @param {{ configDir: string }} ctx */
    setup: async ({ configDir }) => {
      const hostPath = hostCodexAuthPath();
      if (fs.existsSync(hostPath)) {
        original = await fsp.readFile(hostPath, "utf8");
        await fsp.writeFile(path.join(configDir, "auth.json"), original, { mode: 0o600 });
      } else if (process.env.OPENAI_API_KEY) {
        await fsp.writeFile(
          path.join(configDir, "auth.json"),
          JSON.stringify({ OPENAI_API_KEY: process.env.OPENAI_API_KEY }),
          { mode: 0o600 },
        );
      } else {
        throw new Error("no Codex auth found (log in with `codex login` or set OPENAI_API_KEY)");
      }
    },
    /** @param {{ configDir: string }} ctx */
    teardown: async ({ configDir }) => {
      if (original === null) return;
      const hostPath = hostCodexAuthPath();
      const isolated = await fsp.readFile(path.join(configDir, "auth.json"), "utf8").catch(() => null);
      if (!isolated || isolated === original) return;
      const hostNow = await fsp.readFile(hostPath, "utf8").catch(() => null);
      if (hostNow !== original) return;
      const tmp = `${hostPath}.pmx-capture-${process.pid}`;
      await fsp.writeFile(tmp, isolated, { mode: 0o600 });
      await fsp.rename(tmp, hostPath);
      console.error("[auth] Codex refreshed its login during capture; wrote the refreshed auth.json back to the host");
    },
  };
}

/**
 * Start a minimal local loopback Anthropic Messages API server (`127.0.0.1:0`) that responds to
 * trigger words with synthetic `tool_use` SSE events (zero network traffic, zero LLM tokens).
 * Accepts either a single `longCommand` string (legacy `"long"` / `"two"` Bash triggers) or a map of
 * trigger word -> list of `{ name, input }` tool_use blocks.
 * @param {string | Record<string, ReadonlyArray<{ name: string; input: Record<string, unknown> }>>} planSpec
 * @param {string} [defaultText]
 * @param {{ hold?: boolean }} [options] `hold`: stream the text and never finish, so the turn stays running.
 * @returns {Promise<{ baseUrl: string; close: () => Promise<void> }>}
 */
async function startFakeAnthropicMessagesServer(planSpec, defaultText = "done", options = {}) {
  /** @type {Record<string, ReadonlyArray<{ name: string; input: Record<string, unknown> }>>} */
  const triggerMap =
    typeof planSpec === "string"
      ? {
          long: [{ name: "Bash", input: { command: planSpec, description: "demo" } }],
          two: [
            { name: "Bash", input: { command: "touch first-a", description: "demo" } },
            { name: "Bash", input: { command: "touch second-b", description: "demo" } },
          ],
        }
      : planSpec;
  /** Triggers served so far per conversation, keyed by its first trigger (a sub-agent's conversation has its own). @type {Map<string, number>} */
  const served = new Map();
  /** @param {unknown} msgs */
  const plan = (msgs) => {
    if (!Array.isArray(msgs)) return [];
    /** @type {string[]} */
    const words = [];
    for (const msg of msgs) {
      if (!msg || typeof msg !== "object" || msg.role !== "user") continue;
      const blocks = Array.isArray(msg.content) ? msg.content : [{ text: msg.content }];
      for (const block of blocks) {
        if (block && typeof block === "object" && typeof block.text === "string") {
          words.push(block.text.trim());
        }
      }
    }
    const hits = words.filter((w) => Object.hasOwn(triggerMap, w));
    const conversation = hits[0] ?? "";
    if (hits.length <= (served.get(conversation) ?? 0)) return [];
    served.set(conversation, hits.length);
    const key = hits.at(-1);
    return key ? (triggerMap[key] ?? []) : [];
  };

  let reqCounter = 0;
  const server = http.createServer((req, res) => {
    if (req.method !== "POST") {
      res.writeHead(404);
      res.end();
      return;
    }
    /** @type {Buffer[]} */
    const chunks = [];
    req.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on("end", () => {
      /** @type {Record<string, unknown>} */
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch {
        body = {};
      }
      const reqId = ++reqCounter;
      const toolCalls = body.tools ? plan(body.messages) : [];
      const base = {
        id: `msg_${reqId}`,
        type: "message",
        role: "assistant",
        model: typeof body.model === "string" ? body.model : "m",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 1 },
      };
      /** @type {Array<Record<string, unknown>>} */
      const events = [{ type: "message_start", message: base }];
      for (let i = 0; i < toolCalls.length; i++) {
        const call = toolCalls[i];
        events.push(
          { type: "content_block_start", index: i, content_block: { type: "tool_use", id: `toolu_${reqId}_${i}`, name: call.name, input: {} } },
          { type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input) } },
          { type: "content_block_stop", index: i },
        );
      }
      if (toolCalls.length === 0) {
        events.push(
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: defaultText } },
          { type: "content_block_stop", index: 0 },
        );
      }
      events.push(
        { type: "message_delta", delta: { stop_reason: toolCalls.length > 0 ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
        { type: "message_stop" },
      );
      res.writeHead(200, { "content-type": "text/event-stream" });
      // A held stream stops after the text delta: no block or message stop.
      for (const ev of options.hold ? events.slice(0, 3) : events) {
        res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
      }
      if (!options.hold) res.end();
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(undefined));
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("failed to bind local fake Anthropic API server");
  }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve(undefined));
        server.closeAllConnections();
      }),
  };
}

/**
 * Local loopback model for both the Anthropic Messages and the OpenAI Responses APIs (zero network, zero tokens). A
 * request that mentions `stream-now` gets `lines` text lines, one every 500 ms; any other request gets a short reply.
 * A request whose last input mentions a key of `replies` gets that text instead, and one that mentions `misalign-now`
 * fails with Codex's misalignment policy error. One that mentions `ask-now` has Codex ask a question (Plan mode only),
 * and `patch-now` has it add a Markdown file; the request that reports that edit is never answered, so `Escape`
 * interrupts the turn.
 * @param {number} lines
 * @param {{ initialDelayMs?: number; replies?: Record<string, string> }} [opts]
 * @returns {Promise<{ baseUrl: string; done: Promise<void>; close: () => Promise<void> }>}
 */
async function startStreamingModelServer(lines, opts = {}) {
  /** @type {() => void} */
  let resolveDone = () => undefined;
  const done = new Promise((resolve) => {
    resolveDone = () => resolve(undefined);
  });
  const server = http.createServer((req, res) => {
    /** @type {Buffer[]} */
    const chunks = [];
    req.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on("end", async () => {
      const url = (req.url ?? "").split("?")[0];
      const anthropic = url === "/v1/messages";
      if (req.method !== "POST" || (!anthropic && url !== "/v1/responses")) {
        res.writeHead(404);
        res.end();
        return;
      }
      /** @type {Record<string, any>} */
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      const main = JSON.stringify((anthropic ? body.messages : body.input) ?? "");
      // Claude Code's side requests (titles, suggestions) carry no tools and must answer at once.
      const last = JSON.stringify((anthropic ? body.messages : body.input)?.at(-1) ?? "");
      const reply = Object.entries(opts.replies ?? {}).find(([key]) => last.includes(key))?.[1];
      const stream =
        reply === undefined && /stream-now/.test(main) && !/SUGGESTION MODE/.test(main) && (!anthropic || body.tools?.length > 0);
      /** @param {Record<string, unknown> & { type: string }} event */
      const send = (event) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: null, output_tokens_details: null };
      const item = { type: "message", id: "item_1", role: "assistant", content: [] };
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (!anthropic && body.input?.at(-1)?.call_id === "call_patch") {
        send({ type: "response.created", response: { id: "resp_1" } });
        return;
      }
      /** @param {Record<string, unknown>} fields @param {Record<string, unknown>} args */
      const callTool = (fields, args) => {
        const call = { type: "function_call", id: "fc_1", ...fields, arguments: JSON.stringify(args) };
        send({ type: "response.created", response: { id: "resp_1" } });
        send({ type: "response.output_item.added", output_index: 0, item: call });
        send({ type: "response.output_item.done", output_index: 0, item: call });
        send({ type: "response.completed", response: { id: "resp_1", usage } });
        res.end();
      };
      if (!anthropic && last.includes("patch-now")) {
        const patch = "*** Begin Patch\n*** Add File: guide.md\n+Open **Settings \u203a Plugins** to install.\n*** End Patch";
        callTool({ call_id: "call_patch", name: "exec_command" }, { cmd: `apply_patch <<'EOF'\n${patch}\nEOF` });
        return;
      }
      if (!anthropic && last.includes("ask-now")) {
        const options = [{ label: "Small", description: "Only the fix." }, { label: "Large", description: "Fix and refactor." }];
        const question = { id: "scope", header: "Scope", question: "Which scope should I take?", options };
        callTool({ call_id: "call_ask", namespace: "message_user", name: "request_user_input" }, { questions: [question] });
        return;
      }
      if (anthropic) {
        const message = { id: "msg_1", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null };
        send({ type: "message_start", message: { ...message, stop_sequence: null, usage } });
        send({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      } else {
        send({ type: "response.created", response: { id: "resp_1" } });
        send({ type: "response.output_item.added", output_index: 0, item });
      }
      if (stream && opts.initialDelayMs && !res.destroyed) {
        await new Promise((r) => setTimeout(r, opts.initialDelayMs));
      }
      if (!anthropic && last.includes("misalign-now")) {
        const misalignment = {
          error_type: "fixture",
          detailed_explanation: "Fixture finding.",
          steer: { message: "Do not transfer the files." },
        };
        const error = { code: "misalignment_policy_violation", message: "Fixture policy violation.", misalignment };
        send({ type: "response.failed", response: { id: "resp_1", status: "failed", error } });
        res.end();
        return;
      }
      let text = "";
      for (let i = 1; i <= (stream ? lines : 1) && !res.destroyed; i++) {
        const delta = stream ? `streamed line ${i} of the answer\n\n` : (reply ?? "ok");
        text += delta;
        send(
          anthropic
            ? { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: delta } }
            : { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta },
        );
        if (stream) await new Promise((r) => setTimeout(r, 500));
      }
      if (anthropic) {
        send({ type: "content_block_stop", index: 0 });
        send({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage });
        send({ type: "message_stop" });
      } else {
        const doneItem = { ...item, content: [{ type: "output_text", text }] };
        send({ type: "response.output_item.done", output_index: 0, item: doneItem });
        send({ type: "response.completed", response: { id: "resp_1", usage } });
      }
      res.end();
      if (stream) resolveDone();
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(undefined));
  });
  const addr = /** @type {import("node:net").AddressInfo} */ (server.address());
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    done,
    close: () =>
      new Promise((resolve) => {
        resolveDone();
        server.close(() => resolve(undefined));
        server.closeAllConnections();
      }),
  };
}

/**
 * Write the CLI's own bundled model catalog, without Persistent mode, into `configDir`. Where the catalog offers that
 * mode (Codex 0.178+), a new chat gets no goal tools and `/goal <objective>` is sent to the model as a plain prompt
 * (openai/codex#67314, #67315). Without it `/goal <objective>` sets a goal, as it does on 0.177.
 * @param {string} configDir
 * @returns {Promise<string>} the catalog's path, for `model_catalog_json`
 */
async function writeCodexCatalogWithoutPersistentMode(configDir) {
  const { stdout } = await execFileAsync("codex", ["debug", "models", "--bundled"], {
    env: { ...process.env, CODEX_HOME: configDir },
    timeout: 20_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  /** @type {{ models: { supported_reasoning_levels?: { effort: string }[] }[] }} */
  const catalog = JSON.parse(stdout);
  for (const model of catalog.models) {
    model.supported_reasoning_levels = model.supported_reasoning_levels?.filter((level) => level.effort !== "persistent");
  }
  const file = path.join(configDir, "models.json");
  await fsp.writeFile(file, JSON.stringify(catalog));
  return file;
}

/**
 * Point an isolated `CODEX_HOME` at {@link startStreamingModelServer} and trust `cwd`.
 * @param {string} configDir
 * @param {string} cwd
 * @param {string} baseUrl
 * @param {{ model?: string; noStatusLine?: boolean; noPersistentMode?: boolean }} [opts]
 */
async function writeCodexLoopbackConfig(configDir, cwd, baseUrl, opts = {}) {
  const { model = "gpt-fixture", noStatusLine, noPersistentMode } = opts;
  const catalog = noPersistentMode ? await writeCodexCatalogWithoutPersistentMode(configDir) : null;
  await fsp.writeFile(
    path.join(configDir, "config.toml"),
    [
      'model_provider = "fixture"',
      `model = ${JSON.stringify(model)}`,
      ...(catalog ? [`model_catalog_json = ${JSON.stringify(catalog)}`] : []),
      "check_for_update_on_startup = false",
      "[model_providers.fixture]",
      'name = "fixture"',
      `base_url = "${baseUrl}/v1"`,
      'wire_api = "responses"',
      "requires_openai_auth = false",
      "supports_websockets = false",
      `[projects.${JSON.stringify(cwd)}]`,
      'trust_level = "trusted"',
      ...(noStatusLine ? ["[tui]", "status_line = []"] : []),
      "",
    ].join("\n"),
  );
}

/**
 * Screens around a slash panel or slash popup opened while idle and while a reply is streaming (#534, #565).
 * Each scenario replays the flow in a fresh session up to its own frame.
 * @param {"claude" | "codex"} agent
 * @returns {ScenarioSpec[]}
 */
function panelTurnScenarios(agent) {
  const apiKey = "sk-ant-api03-fixture-placeholder-not-real-000000000000";
  const reportedColours = "bg=#000000,fg=#dddddd";
  const emojiReply = Array.from({ length: 30 }, (_, i) => `- row ${i + 1} \u2705\u274c\u2b50\u23f3\u26a1 \u{1f321}\u{1f6e0}\u{1f5d1} done`).join("\n");
  const quotingReply = [
    "The pop-up looks like this:",
    "",
    "```",
    "\u203a 1. Replace current goal",
    "  2. Cancel",
    "",
    "  enter select \u00b7 esc back",
    "```",
    "",
    "- **\u203a Replace** is highlighted",
    "",
    "Pick one there.",
  ].join("\n");
  /** @type {Map<string, { close: () => Promise<void>; done: Promise<void> }>} */
  const servers = new Map();
  /**
   * @param {string} scenario
   * @param {string} description
   * @param {(ctx: InteractContext & { slash: (command: string) => Promise<void>; prompt: () => Promise<boolean>; streamDone: () => Promise<void> }) => Promise<string | null>} run
   * @param {{ lines?: number; initialDelayMs?: number; cols?: number; rows?: number; expectedStatus?: "idle" | "working" | "blocked"; windowStyle?: string; replies?: Record<string, string>; model?: string; noStatusLine?: boolean; noPersistentMode?: boolean }} [cfg]
   * @returns {ScenarioSpec}
   */
  const scene = (scenario, description, run, cfg = {}) => ({
    agent,
    scenario,
    description: `${description} (isolated ${agent === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"} + loopback fake API, zero tokens)`,
    expectedStatus: cfg.expectedStatus ?? "idle",
    expectedDialog: false,
    captureMode: "safe",
    isolatedConfig: true,
    cols: cfg.cols ?? 80,
    rows: cfg.rows ?? 24,
    ...(cfg.windowStyle ? { windowStyle: cfg.windowStyle } : {}),
    // `--no-daemon`: the background app-server daemon would outlive the tmux server.
    argv: agent === "claude" ? ["claude", "--permission-mode", "default"] : ["codex", "--no-daemon"],
    extraEnv: ({ configDir }) => {
      /** @type {Record<string, string>} */
      const claudeEnv = {
        CLAUDE_CONFIG_DIR: configDir,
        ANTHROPIC_API_KEY: apiKey,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_AUTOUPDATER: "1",
      };
      return agent === "claude" ? claudeEnv : { CODEX_HOME: configDir };
    },
    setup: async ({ cwd, configDir }) => {
      const server = await startStreamingModelServer(cfg.lines ?? 60, { initialDelayMs: cfg.initialDelayMs, replies: cfg.replies });
      servers.set(configDir, { close: server.close, done: server.done });
      if (agent === "claude") {
        await fsp.writeFile(
          path.join(configDir, ".claude.json"),
          JSON.stringify({
            hasCompletedOnboarding: true,
            theme: "dark",
            customApiKeyResponses: { approved: [apiKey.slice(-20)], rejected: [] },
            projects: { [cwd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
          }),
        );
        return { extraEnv: { ANTHROPIC_BASE_URL: server.baseUrl } };
      }
      await writeCodexLoopbackConfig(configDir, cwd, server.baseUrl, cfg);
    },
    teardown: async ({ configDir }) => {
      const entry = servers.get(configDir);
      servers.delete(configDir);
      if (entry) await entry.close();
    },
    interact: async (ctx) => {
      // A very small pane draws no footer to wait for: start in a usual one, and let the scenario shrink it.
      if ((cfg.rows ?? 24) < 10) await ctx.resizeWindow(cfg.cols ?? 80, 24);
      // A 30-column pane cuts the hint off after `← for agents`.
      if ((await ctx.waitFor(/\? for shortcuts|\u2190 for agents/, 30_000)) === null) return null;
      const submit = async (/** @type {string} */ text) => {
        await ctx.sendText(text);
        await ctx.sleep(700);
        await ctx.sendKeys(["Enter"]);
      };
      const prompt = async () => {
        await submit("stream-now");
        return (await ctx.waitFor(/streamed line [3-9]/, 30_000)) !== null;
      };
      const streamDone = async () => {
        const entry = servers.get(ctx.configDir);
        if (entry) await entry.done;
      };
      return run({ ...ctx, slash: submit, prompt, streamDone });
    },
  });

  /**
   * Open `command` over a streaming reply, capture `delayMs` later, and return `null` (untested) unless
   * `panelText` actually rendered on screen.
   * @param {string} command
   * @param {number} delayMs
   * @param {RegExp} panelText
   */
  const midTurn = (command, delayMs, panelText) =>
    /** @param {InteractContext & { slash: (c: string) => Promise<void>; prompt: () => Promise<boolean> }} ctx */ async (ctx) => {
      if (!(await ctx.prompt())) return null;
      await ctx.slash(command);
      await ctx.sleep(delayMs);
      const screen = await ctx.capture();
      return panelText.test(stripAnsiEscapes(screen)) ? screen : null;
    };
  /**
   * Type `/` (without Enter) over a streaming reply to open the slash autocomplete popup, capture `delayMs` later,
   * and return `null` (untested) unless `popupText` actually rendered on screen.
   * @param {number} delayMs
   * @param {RegExp} popupText
   */
  const midTurnSlashPopup = (delayMs, popupText) =>
    /** @param {InteractContext & { prompt: () => Promise<boolean> }} ctx */ async (ctx) => {
      if (!(await ctx.prompt())) return null;
      await ctx.sendText("/");
      await ctx.sleep(delayMs);
      const screen = await ctx.capture();
      return popupText.test(stripAnsiEscapes(screen)) ? screen : null;
    };
  /**
   * Open `command` over a short reply and capture once the reply has finished, verifying `panelText` is visible.
   * @param {string} command
   * @param {RegExp} done
   * @param {RegExp} panelText
   */
  const turnEnded = (command, done, panelText) =>
    /** @param {InteractContext & { slash: (c: string) => Promise<void>; prompt: () => Promise<boolean> }} ctx */ async (ctx) => {
      if (!(await ctx.prompt())) return null;
      await ctx.slash(command);
      const screen = await ctx.waitFor(done, 40_000);
      return screen !== null && panelText.test(stripAnsiEscapes(screen)) ? screen : null;
    };

  /**
   * Save two one-turn sessions, then open the `/resume` picker on them.
   * @param {InteractContext & { slash: (c: string) => Promise<void> }} ctx
   * @returns {Promise<string | null>}
   */
  const resumePicker = async (ctx) => {
    for (const title of ["first saved session", "second saved session"]) {
      await ctx.slash(title);
      if ((await ctx.waitFor(/[●⏺] ok/, 30_000)) === null) return null;
      await ctx.slash("/clear");
      await ctx.sleep(1500);
    }
    await ctx.slash("/resume");
    return ctx.waitFor(/Resume session[\s\S]*second saved session[\s\S]*first saved session/, 15_000);
  };

  /**
   * Set a goal, then interrupt its first turn: the thread is left with a paused (unfinished) goal. The objective says
   * `stream-now`, so the goal's turn is still streaming when `Escape` arrives. The scenario must set `noPersistentMode`.
   * @param {InteractContext & { slash: (c: string) => Promise<void> }} ctx
   * @returns {Promise<boolean>}
   */
  const pausedGoal = async (ctx) => {
    await ctx.slash("/goal stream-now fixture objective");
    if ((await ctx.waitFor(/streamed line [2-9]/, 30_000)) === null) return false;
    await ctx.sendKeys(["Escape"]);
    return (await ctx.waitFor(/Goal paused/, 15_000)) !== null;
  };

  if (agent === "claude") {
    const configPanel = /Search settings/;
    const slashPopup = /\/add-dir\b/;
    return [
      scene("slash-resume-60x20", "Claude /resume picker in a narrow pane: the footer wraps inside `esc to close`", resumePicker, {
        cols: 60,
        rows: 20,
      }),
      scene("slash-resume-120x40", "Claude /resume picker in a wide pane", resumePicker, { cols: 120, rows: 40 }),
      scene("slash-resume-preview-80x24", "Claude /resume picker after `Space`: session preview, `Enter` resumes", async (ctx) => {
        if ((await resumePicker(ctx)) === null) return null;
        await ctx.sendKeys(["Space"]);
        return ctx.waitFor(/enter to resume · esc to go back/i, 15_000);
      }),
      {
        ...scene(
          "slash-resume-v2.1.332-78x24",
          "Claude Code 2.1.332 /resume picker with a boxed search field, footer wrapped inside `Esc to close`",
          async (ctx) => {
            const screen = await resumePicker(ctx);
            return screen !== null && /│ ⌕ /.test(stripAnsiEscapes(screen)) ? screen : null;
          },
          { cols: 78, rows: 24 },
        ),
        // Only that CLI version draws this layout: captured when named in --scenarios, with it first on PATH.
        onlyWhenNamed: true,
      },
      scene("panel-composer-80x24", "Claude idle composer at 80x24, the screen before /config", (ctx) => ctx.capture()),
      scene("slash-config-idle-80x24", "Claude /config opened from the idle composer", async (ctx) => {
        await ctx.slash("/config");
        return ctx.waitFor(configPanel, 15_000);
      }),
      scene("slash-config-idle-search-80x24", "Claude idle /config after typing `auto` in its search box", async (ctx) => {
        await ctx.slash("/config");
        if ((await ctx.waitFor(configPanel, 15_000)) === null) return null;
        await ctx.sendText("auto");
        return ctx.waitFor(/⌕ auto/, 15_000);
      }),
      scene("slash-config-midturn-a-80x24", "Claude /config over a streaming reply (turn running)", midTurn("/config", 1500, configPanel)),
      scene("slash-config-midturn-b-80x24", "Claude /config over the same reply, later (turn running)", midTurn("/config", 5000, configPanel)),
      scene("slash-config-turn-ended-80x24", "Claude /config still open after the reply finished", turnEnded("/config", /for \d+s · done/, configPanel), {
        lines: 12,
      }),
      scene(
        "slash-popup-midturn-waiting-80x24",
        "Claude `/` autocomplete popup opened while waiting for the first token (hides spinner and esc to interrupt)",
        async (ctx) => {
          await ctx.slash("stream-now");
          if ((await ctx.waitFor(/esc to interrupt/i, 15_000)) === null) return null;
          await ctx.sendText("/");
          return ctx.waitFor(slashPopup, 15_000);
        },
        { lines: 12, initialDelayMs: 12_000 },
      ),
      scene("slash-popup-midturn-a-80x24", "Claude `/` autocomplete popup over a streaming reply (turn running)", midTurnSlashPopup(1500, slashPopup)),
      scene("slash-popup-midturn-b-80x24", "Claude `/` autocomplete popup over the same reply, later (turn running)", midTurnSlashPopup(4500, slashPopup)),
      scene(
        "slash-popup-closed-postturn-80x24",
        "Claude after a streaming reply finished while `/` was open and Backspace closed the popup",
        async (ctx) => {
          if (!(await ctx.prompt())) return null;
          await ctx.sendText("/");
          if ((await ctx.waitFor(slashPopup, 15_000)) === null) return null;
          await ctx.streamDone();
          await ctx.sleep(600);
          await ctx.sendKeys(["BSpace"]);
          return ctx.waitFor(/for \d+s · done/, 15_000);
        },
        { lines: 12 },
      ),
    ];
  }
  const statusPanel = /Session status/;
  const diffPanel = /│\s*Diff\b/;
  const codexSlashPopup = /›\s+\/model\b/;
  const codexWorkingBanner = /• Working \(\d+(?:\.\d+)?s • esc to interrupt\)/;
  return [
    scene("panel-composer-80x24", "Codex idle composer at 80x24, the screen before /status", (ctx) => ctx.capture()),
    scene("slash-status-idle-overview-80x24", "Codex idle /status panel on the Overview tab", async (ctx) => {
      await ctx.slash("/status");
      return ctx.waitFor(/Limits:/, 15_000);
    }),
    scene("slash-status-idle-config-80x24", "Codex idle /status panel after switching to the Configuration tab", async (ctx) => {
      await ctx.slash("/status");
      if ((await ctx.waitFor(statusPanel, 15_000)) === null) return null;
      await ctx.sendKeys(["Right"]);
      return ctx.waitFor(/Model provider:/, 15_000);
    }),
    scene("slash-status-idle-session-80x24", "Codex idle /status panel after switching to the Session tab", async (ctx) => {
      await ctx.slash("/status");
      if ((await ctx.waitFor(statusPanel, 15_000)) === null) return null;
      await ctx.sendKeys(["Right"]);
      if ((await ctx.waitFor(/Model provider:/, 15_000)) === null) return null;
      await ctx.sendKeys(["Right"]);
      return ctx.waitFor(/Collaboration mode:/, 15_000);
    }),
    scene("slash-status-midturn-a-80x24", "Codex /status over a streaming reply (turn running)", midTurn("/status", 1500, statusPanel)),
    scene("slash-status-midturn-b-80x24", "Codex /status over the same reply, later (turn running)", midTurn("/status", 5000, statusPanel)),
    scene("slash-status-turn-ended-80x24", "Codex /status still open after the reply finished", turnEnded("/status", /Worked for \d+s/, statusPanel), {
      lines: 12,
    }),
    scene("slash-diff-midturn-a", "Codex /diff sidebar beside a streaming reply (turn running)", midTurn("/diff", 1500, diffPanel), { cols: 120, rows: 40 }),
    scene("slash-diff-midturn-b", "Codex /diff sidebar beside the same reply, later (turn running)", midTurn("/diff", 5000, diffPanel), { cols: 120, rows: 40 }),
    scene(
      "slash-popup-midturn-waiting-80x24",
      "Codex `/` autocomplete popup opened while waiting for the first token (pushes `• Working` above line -12)",
      async (ctx) => {
        await ctx.slash("stream-now");
        if ((await ctx.waitFor(codexWorkingBanner, 15_000)) === null) return null;
        await ctx.sendText("/");
        const screen = await ctx.waitFor(codexSlashPopup, 15_000);
        return screen !== null && codexWorkingBanner.test(stripAnsiEscapes(screen)) ? screen : null;
      },
      { lines: 12, initialDelayMs: 12_000, expectedStatus: "working" },
    ),
    scene("slash-popup-midturn-a-80x24", "Codex `/` autocomplete popup over a streaming reply (hides esc to interrupt)", midTurnSlashPopup(1500, codexSlashPopup)),
    scene("slash-popup-midturn-b-80x24", "Codex `/` autocomplete popup over the same reply, later (turn running)", midTurnSlashPopup(4500, codexSlashPopup)),
    // Codex 0.178+ only: an older CLI prints its goal usage here instead, so capture these with a newer one.
    ...[["slash-goal-model-picker-80x24", undefined], ["slash-goal-model-picker-bg-80x24", reportedColours]].map(([scenario, windowStyle]) =>
      scene(
        /** @type {string} */ (scenario),
        "Codex bare `/goal` under a model without Persistent mode: the model picker in place of the composer",
        async (ctx) => {
          await ctx.slash("/goal");
          return ctx.waitFor(/Select a Model for Persistent Mode[\s\S]*esc back/, 15_000);
        },
        { windowStyle },
      ),
    ),
    // Centred confirmation dialogs float over an intact composer; `Enter` picks the highlighted row.
    scene(
      "dialog-goal-replace-120x40",
      "Codex `Replace goal?` dialog floating above the idle composer",
      async (ctx) => {
        if (!(await pausedGoal(ctx))) return null;
        await ctx.slash("/goal replacement objective");
        return ctx.waitFor(/Replace goal\?[\s\S]*esc back/, 15_000);
      },
      { cols: 120, rows: 40, noPersistentMode: true },
    ),
    scene(
      "dialog-goal-replace-30x20",
      "Codex `Replace goal?` dialog in a 30x20 pane, where its rows cover the left margin of the transcript",
      async (ctx) => {
        if (!(await pausedGoal(ctx))) return null;
        await ctx.slash("/goal replacement objective");
        return ctx.waitFor(/Replace goal\?[\s\S]*esc back/, 15_000);
      },
      { cols: 30, rows: 20, noPersistentMode: true },
    ),
    scene(
      "dialog-goal-replace-120x10",
      "Codex `Replace goal?` dialog in a 10-row pane: it is painted over both borders of the composer",
      async (ctx) => {
        if (!(await pausedGoal(ctx))) return null;
        await ctx.slash("/goal replacement objective");
        return ctx.waitFor(/Replace goal\?[\s\S]*esc back/, 15_000);
      },
      { cols: 120, rows: 10, noPersistentMode: true },
    ),
    scene("dialog-goal-resume-80x24", "Codex `Resume paused goal?` dialog after `/resume` of a session with a paused goal", async (ctx) => {
      if (!(await pausedGoal(ctx))) return null;
      await ctx.slash("/new");
      await ctx.sleep(1500);
      await ctx.slash("/resume");
      if ((await ctx.waitFor(/Resume a previous session[\s\S]*fixture objective/, 15_000)) === null) return null;
      await ctx.sendKeys(["Enter"]);
      return ctx.waitFor(/Resume paused goal\?[\s\S]*esc back/, 15_000);
    }, { noPersistentMode: true }),
    ...[[80, 24], [120, 40]].map(([cols, rows]) =>
      scene(
        `dialog-goal-replace-bg-${cols}x${rows}`,
        "Codex `Replace goal?` dialog in a terminal that reports its colours: no composer rules, a filled selection row",
        async (ctx) => {
          if (!(await pausedGoal(ctx))) return null;
          await ctx.slash("/goal replacement objective");
          return ctx.waitFor(/Replace goal\?[\s\S]*esc back/, 15_000);
        },
        { cols, rows, windowStyle: reportedColours, noPersistentMode: true },
      ),
    ),
    scene(
      "dialog-goal-replace-emoji-120x30",
      "Codex `Replace goal?` dialog with emoji of every width in the transcript left of it",
      async (ctx) => {
        if (!(await pausedGoal(ctx))) return null;
        await ctx.slash("emoji-now");
        if ((await ctx.waitFor(/row 30 /, 30_000)) === null) return null;
        await ctx.slash("/goal replacement objective");
        return ctx.waitFor(/Replace goal\?[\s\S]*esc back/, 15_000);
      },
      { cols: 120, rows: 30, windowStyle: reportedColours, replies: { "emoji-now": emojiReply }, noPersistentMode: true },
    ),
    scene(
      "dialog-misalignment-80x24",
      "Codex misalignment confirmation: a centred dialog without key hints, where `Enter` acknowledges the findings",
      async (ctx) => {
        await ctx.slash("misalign-now");
        if ((await ctx.waitFor(/Chat paused as a precaution[\s\S]*Review findings/, 30_000)) === null) return null;
        await ctx.sendKeys(["Enter"]);
        if ((await ctx.waitFor(/q close/, 15_000)) === null) return null;
        await ctx.sendKeys(["q"]);
        return ctx.waitFor(/Acknowledge findings and continue[\s\S]*Back/, 15_000);
      },
      { expectedStatus: "blocked" },
    ),
    scene(
      "dialog-quoted-answer-60x30",
      "No dialog: an answer quotes one in a code block and in bold, in a 60-column pane",
      async (ctx) => {
        await ctx.slash("quote-now");
        return ctx.waitFor(/Pick one there[\s\S]*(\? for shortcuts|for agents)/, 30_000);
      },
      { cols: 60, rows: 30, replies: { "quote-now": quotingReply } },
    ),
    scene(
      "dialog-quoted-bg-80x24",
      "No dialog: a sent message quotes one and the draft its rows, in a terminal that reports its colours, on shaded rows",
      async (ctx) => {
        const quoted = "\u203a Resume goal\n  Leave paused\n\n  enter select \u00b7 esc back";
        await ctx.pasteText(`why does codex show\n${quoted}`);
        await ctx.sleep(700);
        await ctx.sendKeys(["Enter"]);
        if ((await ctx.waitFor(/[●•] ok/, 30_000)) === null) return null;
        // No footer in the draft: with no rules to mark the composer, a quoted footer reads as a panel's own.
        await ctx.pasteText("and this one\n\u203a Resume goal\n  Leave paused");
        return ctx.waitFor(/and this one[\s\S]*Leave paused/, 15_000);
      },
      { windowStyle: reportedColours },
    ),
    scene(
      "dialog-quoted-diff-bg-80x24",
      "No dialog: an interrupted turn leaves a Markdown diff open, with a bold `\u203a` inside an added line's fill",
      async (ctx) => {
        await ctx.slash("patch-now");
        if ((await ctx.waitFor(/Settings \u203a Plugins[\s\S]*esc to interrupt/, 30_000)) === null) return null;
        await ctx.sendKeys(["Escape"]);
        return ctx.waitFor(/Settings \u203a Plugins[\s\S]*Conversation interrupted/, 15_000);
      },
      { windowStyle: reportedColours },
    ),
    scene(
      "dialog-quoted-question-80x30",
      "A real question below an answer that quotes a dialog: the question, not the quote, is what takes `Enter`",
      async (ctx) => {
        await ctx.slash("/plan");
        await ctx.sleep(1000);
        await ctx.slash("quote-now");
        if ((await ctx.waitFor(/Pick one there/, 30_000)) === null) return null;
        await ctx.slash("ask-now");
        return ctx.waitFor(/Which scope should I take\?[\s\S]*enter to submit answer/, 15_000);
      },
      { rows: 30, expectedStatus: "blocked", replies: { "quote-now": quotingReply } },
    ),
    // A shaded composer has no rules: its footer is all that shows where it ends.
    scene(
      "footer-goal-paused-bg-60x24",
      "A paused goal in the footer of a shaded composer, under a status line that wraps",
      async (ctx) => {
        await ctx.slash("first saved session");
        if ((await ctx.waitFor(/[●•] ok/, 30_000)) === null || !(await pausedGoal(ctx))) return null;
        return ctx.waitFor(/Goal paused \(\/goal resume\)/, 5_000);
      },
      { cols: 60, rows: 24, windowStyle: reportedColours, noPersistentMode: true },
    ),
    scene(
      "footer-goal-active-bg-120x40",
      "A running goal and its elapsed time in the footer of a shaded composer",
      async (ctx) => {
        await ctx.slash("/goal stream-now fixture objective");
        return ctx.waitFor(/streamed line [3-9][\s\S]*Pursuing goal \(\d+s\)/, 30_000);
      },
      { cols: 120, rows: 40, windowStyle: reportedColours, expectedStatus: "working", noPersistentMode: true },
    ),
    scene(
      "footer-custom-model-bg-80x24",
      "A model Codex does not know, in the footer of a shaded composer",
      async (ctx) => {
        await ctx.slash("first saved session");
        return ctx.waitFor(/[●•] ok[\s\S]*my-own-model/, 30_000);
      },
      { windowStyle: reportedColours, model: "my-own-model" },
    ),
    scene(
      "footer-quoted-draft-bg-80x24",
      "An unsent draft in a shaded composer that quotes a footer, above the real one",
      async (ctx) => {
        if (!(await pausedGoal(ctx))) return null;
        await ctx.pasteText("the footer said\n\n  gpt-fixture default \u00b7 /tmp\n  Goal paused (/goal resume)");
        return ctx.waitFor(/the footer said[\s\S]*for agents|the footer said[\s\S]*Goal paused[\s\S]*Goal paused/, 15_000);
      },
      { windowStyle: reportedColours, noPersistentMode: true },
    ),
    scene(
      "footer-wrapped-draft-bg-60x24",
      "An unsent draft over a wrapped status line with no hint row under it, in a shaded composer",
      async (ctx) => {
        await ctx.pasteText("a draft above the status line");
        return ctx.waitFor(/above the status line/, 15_000);
      },
      { cols: 60, rows: 24, windowStyle: reportedColours, model: "my-own-model-with-a-much-longer-name-v2" },
    ),
    // A 5-row pane draws no footer: the last paragraph of a draft is the last thing on the screen.
    ...[
      ["footer-none-draft-bg-80x5", "", "see \u00b7 /tmp/x"],
      ["footer-none-typed-draft-bg-80x5", "hello", "Plan mode"],
    ].map(([scenario, first, last]) =>
      scene(
        scenario,
        "An unsent draft in a pane too small for a footer, ending in a paragraph that reads like one",
        async (ctx) => {
          await ctx.pasteText(`${first}\n\n${last}`);
          if ((await ctx.waitFor(new RegExp(last), 15_000)) === null) return null;
          await ctx.resizeWindow(80, 5);
          await ctx.sleep(2_000);
          return ctx.waitFor(new RegExp(last), 5_000);
        },
        { rows: 5, windowStyle: reportedColours },
      ),
    ),
    scene(
      "footer-no-status-goal-bg-44x24",
      "A paused goal in the footer of a shaded composer with the status line turned off: a hint row alone",
      async (ctx) => {
        if (!(await pausedGoal(ctx))) return null;
        return ctx.waitFor(/Goal paused \(\/goal resume\)/, 5_000);
      },
      { cols: 44, rows: 24, windowStyle: reportedColours, noStatusLine: true, noPersistentMode: true },
    ),
    scene("dialog-archive-80x24", "Codex `/archive` confirmation dialog (the same centred dialog, not about goals)", async (ctx) => {
      await ctx.slash("first saved session");
      if ((await ctx.waitFor(/[●•] ok/, 30_000)) === null) return null;
      await ctx.slash("/archive");
      return ctx.waitFor(/Archive this session\?[\s\S]*esc back/, 15_000);
    }),
    scene(
      "dialog-quoted-80x24",
      "No dialog: a sent message and the unsent draft both quote one, rows and footer included",
      async (ctx) => {
        const quoted = "\u203a Resume goal\n  Leave paused\n\n  enter select \u00b7 esc back";
        await ctx.pasteText(`why does codex show\n${quoted}`);
        await ctx.sleep(700);
        await ctx.sendKeys(["Enter"]);
        if ((await ctx.waitFor(/[●•] ok/, 30_000)) === null) return null;
        await ctx.pasteText(`and this one\n${quoted}`);
        return ctx.waitFor(/and this one[\s\S]*esc back/, 15_000);
      },
    ),
    scene(
      "dialog-quoted-draft-60x24",
      "No dialog: the unsent draft quotes one in a 60-column pane, where its cursor row lands in the dialog's column",
      async (ctx) => {
        await ctx.pasteText("and this one\n\u203a Resume goal\n  Leave paused\n\n  enter select \u00b7 esc back");
        return ctx.waitFor(/and this one[\s\S]*esc back/, 15_000);
      },
      { cols: 60, rows: 24 },
    ),
  ];
}

/**
 * Poll the pane until `pattern` matches, let the dialog finish drawing, and return the settled frame.
 * @param {() => Promise<string>} capture
 * @param {RegExp} pattern
 * @param {number} timeoutMs
 * @returns {Promise<string | null>}
 */
async function waitForDialog(capture, pattern, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
    if (!pattern.test(await capture())) continue;
    await new Promise((r) => setTimeout(r, 1500));
    const settled = await capture();
    if (pattern.test(settled)) return settled;
  }
  return null;
}

/**
 * Wait for an authenticated `agy` session (using session-only `--settings` workspace trust, never saved)
 * to finish rendering its settled idle composer, then dismiss any startup notice banner with Esc.
 * @param {{
 *   sendKeys: (keys: string[]) => Promise<void>;
 *   capture: () => Promise<string>;
 *   ready?: RegExp;
 * }} ctx  `ready` is what the settled screen shows; by default a footer with a mode label.
 * @returns {Promise<string | null>}
 */
async function waitForAgyIdle({ sendKeys, capture, ready: readyPattern = /\b(?:auto|plan|accept-edits)\s*·/i }) {
  const deadline = Date.now() + 20_000;
  let ready = false;
  let loginHits = 0;
  while (Date.now() < deadline) {
    const plain = stripAnsiEscapes(await capture());
    if (/select login method/i.test(plain) && !/signing in/i.test(plain)) {
      loginHits += 1;
      if (loginHits >= 4) return null;
    } else {
      loginHits = 0;
    }
    if (plain.includes("Antigravity CLI") && readyPattern.test(plain)) {
      ready = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!ready) return null;
  await new Promise((r) => setTimeout(r, 400));
  const beforeEsc = stripAnsiEscapes(await capture());
  if (beforeEsc.includes("esc to dismiss")) {
    await sendKeys(["Escape"]);
    await new Promise((r) => setTimeout(r, 400));
  }
  return capture();
}

/** Idle `agy` footers by permission mode: a label before the model, or none (skip-permissions and request-review). */
const AGY_UNLABELLED_FOOTER_RE = /^\? for shortcuts\s{2,}Gemini\b/m;
/** @param {string} mode */
const agyFooterRe = (mode) => new RegExp(`^\\? for shortcuts\\s{2,}${mode} · Gemini\\b`, "m");

/** Dummy files seeded into the temp workspace so `@` file mentions have candidates. */
const DUMMY_WORKSPACE_FILES = /** @type {const} */ ([
  ["README.md", "# demo workspace\n"],
  ["package.json", '{ "name": "demo", "private": true }\n'],
  ["src/app.ts", "export const app = 1;\n"],
  ["src/util.ts", "export const util = 2;\n"],
  ["docs/guide.md", "# guide\n"],
]);

/** @param {string} cwd */
async function seedDummyWorkspace(cwd) {
  for (const [rel, content] of DUMMY_WORKSPACE_FILES) {
    await fsp.mkdir(path.dirname(path.join(cwd, rel)), { recursive: true });
    await fsp.writeFile(path.join(cwd, rel), content);
  }
}

/** 1x1 PNG for image-attachment scenarios. */
const TINY_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

/** Message pasted after the image in `input-image-path-spaces`. */
export const IMAGE_FOLLOW_UP_TEXT = "describe this image";

/** Settle delay the tmux split path waits between writing a prompt and re-reading the box (`tui-prompt.ts`). */
export const PROMPT_SETTLE_MS = 120;

/** A long bracketed paste (40 lines, > 3000 chars) that both Claude Code and Codex collapse into a paste badge. */
export const LONG_PASTE_TEXT = Array.from(
  { length: 40 },
  (_, i) => `Line ${i + 1} of a pasted note about the parser fixtures and the prompt guard behaviour.`,
).join("\n");

/** A short multi-line paste that both TUIs show inline (no badge). */
export const SHORT_MULTILINE_TEXT = "first line of the draft\nsecond line of the draft\nthird line";

/** A single-line draft long enough to wrap inside a 120-column box. */
export const WRAPPED_DRAFT_TEXT =
  "please read the parser in src/app.ts and the helpers in src/util.ts, then explain how the prompt box is detected and which screens are treated as an open completion menu";

/** Single-line ASCII prompt (~693 chars, <=800) that wraps >7 rows and scrolls inline in an 80x24 Claude composer. */
export const SCROLLED_SINGLE_LINE_TEXT = `${Array.from(
  { length: 14 },
  (_, i) => `seg${String(i + 1).padStart(2, "0")}_abcdefghijklmnopqrstuvwxyz_0123456789_abcd`,
).join(" ")} _END700`;

/** Single-line ASCII prompt (~843 chars, <1000) that scrolls inline in 80x24 Codex (right-edge `↑`) and Agy (`↑ N more lines`). */
export const SCROLLED_CODEX_AGY_TEXT = `${Array.from(
  { length: 17 },
  (_, i) => `segment_${String(i + 1).padStart(2, "0")}_abcdefghijklmnopqrstuvwxyz_0123456789`,
).join(" ")} _END_ASCII`;

/** 24 KiB single-line UTF-8 prompt (8111 chars): scrolls inline on unbracketed Claude and collapses to a badge on bracketed Agy. */
export const LONG_SINGLE_LINE_UTF8_TEXT = `${"长文本".repeat(2700)}_END_SINGLE`;

/**
 * @typedef {{
 *   scenario: string;
 *   description: string;
 *   input: string;
 *   cols?: number;
 *   rows?: number;
 *   expectedInputBox: ExpectedInputBoxSpec;
 *   expectedVerifyPasted?: ExpectedVerifyPastedSpec;
 *   run: (ctx: InteractContext) => Promise<string | null>;
 * }} InputStep
 */

/**
 * Prompt-box screens shared by Claude Code and Codex. Text is typed (`send-keys -l`) or pasted (`paste-buffer -p`)
 * but Enter is never sent; each scenario starts a fresh agent, and the tmux server is killed after the capture.
 * @param {"claude" | "codex"} agent
 * @param {RegExp} readyPattern  visible once the agent accepts input
 * @returns {InputStep[]}
 */
function inputBoxSteps(agent, readyPattern) {
  /** @param {InteractContext} ctx */
  const ready = async (ctx) => {
    if ((await ctx.waitFor(readyPattern, 30_000)) === null) return false;
    await ctx.waitStable(3000);
    return true;
  };
  /**
   * Type `text` and return the settled screen once `pattern` shows.
   * @param {string} text
   * @param {RegExp} pattern
   */
  const typed = (text, pattern) => /** @param {InteractContext} ctx */ async (ctx) => {
    if (!(await ready(ctx))) return null;
    await ctx.sendText(text);
    return ctx.waitFor(pattern, 15_000);
  };
  /**
   * Type `text` and capture after exactly the split path's settle delay (what its post-paste check sees).
   * @param {string} text
   */
  const typedAfterSettle = (text) => /** @param {InteractContext} ctx */ async (ctx) => {
    if (!(await ready(ctx))) return null;
    await ctx.sendText(text);
    await ctx.sleep(PROMPT_SETTLE_MS);
    return ctx.capture();
  };
  /**
   * @param {string} text
   * @param {RegExp} pattern
   */
  const pasted = (text, pattern) => /** @param {InteractContext} ctx */ async (ctx) => {
    if (!(await ready(ctx))) return null;
    await ctx.pasteText(text);
    return ctx.waitFor(pattern, 15_000);
  };
  const slashFilter = agent === "claude" ? "/eff" : "/mo";
  const slashFilteredTarget = agent === "claude" ? "/effort" : "/model";
  const slashFilterRe = agent === "claude" ? /^\s+❯ \/effort\s{2,}\S/m : /^› \/model\s{2,}\S/m;
  const promptGlyph = agent === "claude" ? "❯" : "›";
  const slashRows = agent === "claude" ? /\/add-dir\b/ : /\/model\b/;
  const pasteBadgePattern =
    agent === "claude" ? "^\\[Pasted text #\\d+ \\+\\d+ lines\\]$" : "^\\[Pasted Content \\d+ chars\\]$";

  /** @type {InputStep[]} */
  const steps = [
    {
      scenario: "input-placeholder",
      description: "Idle, empty box showing the dim placeholder suggestion",
      input: "(nothing typed)",
      expectedInputBox: { kind: "empty" },
      run: async (ctx) => ((await ready(ctx)) ? ctx.capture() : null),
    },
    {
      scenario: "input-draft",
      description: "Single-line draft typed with send-keys -l, not submitted",
      input: "send-keys -l 'fix the failing parser test'",
      expectedInputBox: { kind: "draft", text: "fix the failing parser test" },
      expectedVerifyPasted: { text: "fix the failing parser test", ok: true, stripAnsi: true },
      run: typed("fix the failing parser test", /fix the failing parser test/),
    },
    {
      scenario: "input-draft-wrapped",
      description: "Long single-line draft that wraps across box rows, not submitted",
      input: "send-keys -l <WRAPPED_DRAFT_TEXT>",
      expectedInputBox: { kind: "draft" },
      expectedVerifyPasted: { text: WRAPPED_DRAFT_TEXT, ok: true, stripAnsi: true },
      run: typed(WRAPPED_DRAFT_TEXT, /completion menu/),
    },
    {
      scenario: "input-draft-multiline",
      description: "Short three-line bracketed paste shown inline, not submitted",
      input: "paste-buffer -p <SHORT_MULTILINE_TEXT>",
      expectedInputBox: { kind: "draft", text: SHORT_MULTILINE_TEXT },
      expectedVerifyPasted: { text: SHORT_MULTILINE_TEXT, ok: true, stripAnsi: true },
      run: pasted(SHORT_MULTILINE_TEXT, /third line/),
    },
    {
      scenario: "input-mention-popup",
      description: "`@` file-mention popup open for `look at @src`",
      input: "send-keys -l 'look at @src'",
      expectedInputBox: { kind: "completion_menu", menuKind: "mention", text: "look at @src" },
      expectedVerifyPasted: { text: "look at @src", ok: false, reason: "completion_menu", stripAnsi: true },
      run: typed("look at @src", agent === "claude" ? /\+ src\/app\.ts/ : /app\.ts\s+src\//),
    },
    {
      scenario: "input-slash-popup",
      description: "`/` slash-command popup open with the first row highlighted",
      input: "send-keys -l '/'",
      expectedInputBox: { kind: "completion_menu", menuKind: "slash", text: "/", requireHighlightedSlash: true },
      run: typed("/", slashRows),
    },
    {
      scenario: "input-slash-filtered",
      description: `Slash popup filtered by \`${slashFilter}\` with the matching row highlighted`,
      input: `send-keys -l '${slashFilter}'`,
      expectedInputBox: {
        kind: "completion_menu",
        menuKind: "slash",
        text: slashFilter,
        highlightedSlashIncludes: slashFilteredTarget,
      },
      expectedVerifyPasted: { text: slashFilter, ok: false, reason: "completion_menu", stripAnsi: true },
      run: typed(slashFilter, slashFilterRe),
    },
    {
      scenario: "input-slash-popup-narrow",
      description: "`/` slash-command popup in a 70-column window",
      input: "send-keys -l '/'",
      cols: 70,
      expectedInputBox: { kind: "completion_menu", menuKind: "slash", text: "/", requireHighlightedSlash: true },
      run: typed("/", slashRows),
    },
    {
      scenario: "input-slash-filtered-narrow",
      description: `Slash popup filtered by \`${slashFilter}\` in a 70-column window`,
      input: `send-keys -l '${slashFilter}'`,
      cols: 70,
      expectedInputBox: {
        kind: "completion_menu",
        menuKind: "slash",
        text: slashFilter,
        highlightedSlashIncludes: slashFilteredTarget,
      },
      expectedVerifyPasted: { text: slashFilter, ok: false, reason: "completion_menu", stripAnsi: true },
      run: typed(slashFilter, slashFilterRe),
    },
    {
      scenario: "input-bash-empty",
      description: "Shell mode entered with `!`, nothing typed after it",
      input: "send-keys -l '!'",
      expectedInputBox: { kind: "bash_mode", text: "" },
      run: typed("!", agent === "claude" ? /^!\s/m : /shell mode/i),
    },
    {
      scenario: "input-bash-draft",
      description: "Shell mode with `ls -la` typed after `!`, not run",
      input: "send-keys -l '!' then send-keys -l 'ls -la'",
      expectedInputBox: { kind: "bash_mode", text: "ls -la" },
      expectedVerifyPasted: { text: "ls -la", ok: false, reason: "bash_mode", stripAnsi: true },
      run: async (ctx) => {
        if (!(await ready(ctx))) return null;
        await ctx.sendText("!");
        if ((await ctx.waitFor(agent === "claude" ? /^!\s/m : /shell mode/i, 10_000)) === null) return null;
        await ctx.sendText("ls -la");
        return ctx.waitFor(/^!\s*ls -la/m, 10_000);
      },
    },
    {
      scenario: "input-cmd-hint",
      description: "`/model ` typed: the slash command with its argument hint / options, if any",
      input: "send-keys -l '/model '",
      expectedInputBox: { kind: "draft", text: "/model" },
      expectedVerifyPasted:
        agent === "claude"
          ? { text: "/model", ok: false, reason: "mismatch", stripAnsi: true }
          : { text: "/model", ok: true, stripAnsi: true },
      run: typed("/model ", new RegExp(`^${promptGlyph}\\s/model`, "m")),
    },
    {
      scenario: "input-paste-badge",
      description: "Long bracketed paste (40 lines, 3311 chars) collapsed into the paste badge, not submitted",
      input: "load-buffer + paste-buffer -p <LONG_PASTE_TEXT>",
      expectedInputBox: { kind: "draft", textPattern: pasteBadgePattern },
      expectedVerifyPasted: { text: LONG_PASTE_TEXT, ok: true, stripAnsi: true },
      run: pasted(LONG_PASTE_TEXT, /\[Pasted (?:text|Content)/i),
    },
  ];

  if (agent === "claude") {
    steps.push(
      {
        scenario: "input-placeholder-narrow60",
        description: "Idle box with placeholder in a 60-column window (where a wrapped `/effort` footer used to appear)",
        input: "(nothing typed)",
        cols: 60,
        expectedInputBox: { kind: "empty" },
        run: async (ctx) => ((await ready(ctx)) ? ctx.capture() : null),
      },
      {
        scenario: "input-placeholder-narrow80",
        description: "Idle box with placeholder in an 80-column window",
        input: "(nothing typed)",
        cols: 80,
        expectedInputBox: { kind: "empty" },
        run: async (ctx) => ((await ready(ctx)) ? ctx.capture() : null),
      },
      {
        scenario: "input-cmd-args",
        description: "`/model sonnet` typed in one send-keys -l burst, settled (issue #86 question a)",
        input: "send-keys -l '/model sonnet'",
        expectedInputBox: { kind: "draft", text: "/model sonnet" },
        expectedVerifyPasted: { text: "/model sonnet", ok: true, stripAnsi: true },
        run: typed("/model sonnet", /^❯\s\/model sonnet/m),
      },
      {
        scenario: "input-cmd-args-settle",
        description: `\`/model sonnet\` typed in one send-keys -l burst, captured ${PROMPT_SETTLE_MS} ms later like the split path's post-paste check`,
        input: "send-keys -l '/model sonnet'",
        expectedInputBox: { kind: "draft", text: "/model sonnet" },
        expectedVerifyPasted: { text: "/model sonnet", ok: true, stripAnsi: true },
        run: typedAfterSettle("/model sonnet"),
      },
      {
        scenario: "input-mention-trailing",
        description: "Prompt ending in `@src/app` typed in one send-keys -l burst, settled (issue #86 question b)",
        input: "send-keys -l 'please review @src/app'",
        expectedInputBox: { kind: "completion_menu", menuKind: "mention", text: "please review @src/app" },
        expectedVerifyPasted: { text: "please review @src/app", ok: false, reason: "completion_menu", stripAnsi: true },
        run: typed("please review @src/app", /\+ src\/app\.ts/),
      },
      {
        scenario: "input-mention-trailing-settle",
        description: `Prompt ending in \`@src/app\` typed in one send-keys -l burst, captured ${PROMPT_SETTLE_MS} ms later like the split path's post-paste check`,
        input: "send-keys -l 'please review @src/app'",
        expectedInputBox: { kind: "completion_menu", menuKind: "mention", text: "please review @src/app" },
        expectedVerifyPasted: { text: "please review @src/app", ok: false, reason: "completion_menu", stripAnsi: true },
        run: typedAfterSettle("please review @src/app"),
      },
      {
        scenario: "input-slash-single",
        description: "Slash popup filtered by `/keyb` leaving a single cursor-highlighted candidate row (`/keybindings`)",
        input: "send-keys -l '/keyb'",
        expectedInputBox: {
          kind: "completion_menu",
          menuKind: "slash",
          text: "/keyb",
          highlightedSlashIncludes: "/keybindings",
        },
        expectedVerifyPasted: { text: "/keyb", ok: false, reason: "completion_menu", stripAnsi: true },
        run: typed("/keyb", /^\s+❯ \/keybindings\s{2,}\S/m),
      },
      {
        scenario: "input-scrolled-inline",
        description: "Long single-line ASCII prompt (~700 chars) scrolling inline past Claude's 80x24 viewport (`↑ N more`), not submitted",
        input: "send-keys -l <SCROLLED_SINGLE_LINE_TEXT>",
        cols: 80,
        rows: 24,
        expectedInputBox: { kind: "draft" },
        expectedVerifyPasted: {
          text: SCROLLED_SINGLE_LINE_TEXT,
          ok: true,
          stripAnsi: true,
          preBoxText: "",
        },
        run: typed(SCROLLED_SINGLE_LINE_TEXT, /↑\s*\d+\s+more.*[\s\S]*_END700/),
      },
      {
        scenario: "input-paste-badge-24k",
        description: "24 KiB single-line UTF-8 bracketed paste collapsed into one paste badge, not submitted",
        input: "load-buffer + paste-buffer -p <LONG_SINGLE_LINE_UTF8_TEXT>",
        cols: 80,
        rows: 24,
        expectedInputBox: { kind: "draft", text: "[Pasted text #1]" },
        expectedVerifyPasted: {
          text: LONG_SINGLE_LINE_UTF8_TEXT,
          ok: true,
          stripAnsi: true,
          preBoxText: "",
        },
        // Mux sends a long prompt as a bracketed paste; an unmarked one can end up as two badges (#583).
        run: async (ctx) => {
          if (!(await ready(ctx))) return null;
          await ctx.pasteText(LONG_SINGLE_LINE_UTF8_TEXT);
          return ctx.waitFor(/\[Pasted text #1\]/, 20_000);
        },
      },
    );
  }
  if (agent === "codex") {
    steps.push({
      scenario: "input-image-path-spaces",
      description: "Saved image whose path has spaces, pasted single-quoted, then a pasted message (#603), not submitted",
      input: "paste-buffer -p '<CWD>/my state dir/sample.png' (with the quotes) + paste-buffer -p <IMAGE_FOLLOW_UP_TEXT>",
      expectedInputBox: { kind: "draft", text: `[Image #1] ${IMAGE_FOLLOW_UP_TEXT}` },
      expectedVerifyPasted: { text: `[Image #1] ${IMAGE_FOLLOW_UP_TEXT}`, ok: true, stripAnsi: true },
      run: async (ctx) => {
        const imagePath = path.join(ctx.cwd, "my state dir", "sample.png");
        await fsp.mkdir(path.dirname(imagePath));
        await fsp.writeFile(imagePath, TINY_PNG_BYTES);
        if (!(await ready(ctx))) return null;
        await ctx.pasteText(`'${imagePath}'`);
        if ((await ctx.waitFor(/\[Image #1\]/, 10_000)) === null) return null;
        await ctx.pasteText(IMAGE_FOLLOW_UP_TEXT);
        return ctx.waitFor(/describe this image/, 15_000);
      },
    });
    steps.push({
      scenario: "input-scrolled-inline",
      description: "Long single-line ASCII prompt (~843 chars, <1000) scrolling inline in 80x24 Codex with right-edge `↑`, not submitted",
      input: "load-buffer + paste-buffer -p <SCROLLED_CODEX_AGY_TEXT>",
      cols: 80,
      rows: 24,
      expectedInputBox: { kind: "draft" },
      expectedVerifyPasted: {
        text: SCROLLED_CODEX_AGY_TEXT,
        // Codex does not say how many rows are hidden, so Enter is withheld.
        ok: false,
        reason: "mismatch",
        stripAnsi: true,
        preBoxText: "",
      },
      run: pasted(SCROLLED_CODEX_AGY_TEXT, /↑[\s\S]*_END_ASCII/),
    });
  }
  return steps;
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
        expectedDialogKind: "workspace_trust",
        expectedDialogInitialHighlight: "deny",
        expectedInputBox: { kind: "unknown" },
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
      for (const step of inputBoxSteps("claude", /Try "|^❯/m)) {
        specs.push({
          agent: "claude",
          scenario: step.scenario,
          description: `${step.description} (ANSI; isolated pre-trusted CLAUDE_CONFIG_DIR, placeholder API key, Enter never pressed)`,
          expectedStatus: "idle",
          expectedDialog: false,
          expectedInputBox: step.expectedInputBox,
          ...(step.expectedVerifyPasted ? { expectedVerifyPasted: step.expectedVerifyPasted } : {}),
          captureMode: "safe",
          isolatedConfig: true,
          gitInit: true,
          captureAnsi: true,
          input: step.input,
          ...(step.cols ? { cols: step.cols } : {}),
          ...(step.rows ? { rows: step.rows } : {}),
          // Not `--bare`: real sessions run without it (Claude Code 2.1.345 shows the dim placeholder either way).
          argv: ["claude"],
          extraEnv: ({ configDir }) => ({
            CLAUDE_CONFIG_DIR: configDir,
            ANTHROPIC_API_KEY: placeholderAnthropicKey,
          }),
          setup: async ({ cwd, configDir }) => {
            await seedDummyWorkspace(cwd);
            await fsp.writeFile(
              path.join(configDir, ".claude.json"),
              JSON.stringify({
                hasCompletedOnboarding: true,
                customApiKeyResponses: { approved: [placeholderAnthropicKey.slice(-20)], rejected: [] },
                projects: { [cwd]: { hasTrustDialogAccepted: true } },
              }),
            );
          },
          interact: step.run,
        });
      }
      for (const geom of [
        { scenario: "slash-model", description: "Interactive /model selector panel at 120x40" },
        { scenario: "slash-model-narrow80", description: "Interactive /model selector panel at 80x24", cols: 80, rows: 24 },
      ]) {
        specs.push({
          agent: "claude",
          scenario: geom.scenario,
          description: `${geom.description} (ANSI; isolated pre-trusted CLAUDE_CONFIG_DIR, placeholder API key, zero tokens, dismissed with Esc)`,
          expectedStatus: "idle",
          expectedDialog: false,
          expectedInputBox: { kind: "unknown" },
          captureMode: "safe",
          isolatedConfig: true,
          gitInit: true,
          captureAnsi: true,
          input: "/model",
          ...(geom.cols ? { cols: geom.cols } : {}),
          ...(geom.rows ? { rows: geom.rows } : {}),
          argv: ["claude"],
          extraEnv: ({ configDir }) => ({
            CLAUDE_CONFIG_DIR: configDir,
            ANTHROPIC_API_KEY: placeholderAnthropicKey,
            ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            DISABLE_AUTOUPDATER: "1",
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
          interact: async ({ sendText, sendKeys, sleep, waitFor }) => {
            if ((await waitFor(/Try "|^❯/m, 15_000)) === null) return null;
            await sendText("/model");
            await sleep(400);
            await sendKeys(["Enter"]);
            const screen = await waitFor(/Select model[\s\S]*enter to save\s*·\s*esc to cancel/i, 12_000);
            await sendKeys(["Escape"]).catch(() => undefined);
            return screen;
          },
        });
      }
      {
        // Issue #503: Claude Code history containing `❯ /model` + `⎿  Set model to …` directly above the
        // input box (bridged by the above-box hint/status line in full viewports or short panes).
        // Strictly zero tokens: local loopback fake Anthropic API + isolated CLAUDE_CONFIG_DIR; Enter is never pressed on the final draft.
        const viewportFillReply = Array.from(
          { length: 28 },
          (_, i) => `Line ${String(i + 1).padStart(2, "0")}: fixture transcript output for viewport fill.`,
        ).join("\n");
        /** @type {Map<string, () => Promise<void>>} */
        const slashHistoryFakeServers = new Map();
        /**
         * @type {Array<{
         *   scenario: string;
         *   description: string;
         *   input: string;
         *   rows?: number;
         *   useFakeTurn: boolean;
         *   expectedInputBox: ExpectedInputBoxSpec;
         *   expectedVerifyPasted: ExpectedVerifyPastedSpec;
         *   enterFinalDraft: (ctx: InteractContext) => Promise<string | null>;
         * }>}
         */
        const slashHistoryScenarios = [
          {
            scenario: "input-after-slash-history-draft",
            description:
              "Plain-text draft in input box after viewport-filling turn and `/model` history (`❯ /model` + `⎿ Set model to …` above the input border; issue #503)",
            input: "1 fake turn -> /model -> Enter -> send-keys -l 'fix the failing parser test'",
            useFakeTurn: true,
            expectedInputBox: { kind: "draft", text: "fix the failing parser test" },
            expectedVerifyPasted: { text: "fix the failing parser test", ok: true, stripAnsi: true },
            enterFinalDraft: async (ctx) => {
              await ctx.sendText("fix the failing parser test");
              return ctx.waitFor(/^❯\s+fix the failing parser test/m, 15_000);
            },
          },
          {
            scenario: "input-after-slash-history-attachment",
            description:
              "Image badge + attached file path in input box after viewport-filling turn and `/model` history (`❯ /model` + `⎿ Set model to …` above the input border; issue #503)",
            input: "1 fake turn -> /model -> Enter -> paste PNG path + ' [Attached file: <CWD>/qa-notes.txt]'",
            useFakeTurn: true,
            expectedInputBox: {
              kind: "draft",
              text: "[Image #1] [Attached file: /tmp/pmx-workspace/qa-notes.txt]",
            },
            expectedVerifyPasted: {
              text: "[Image #1] [Attached file: /tmp/pmx-workspace/qa-notes.txt]",
              ok: true,
              stripAnsi: true,
            },
            enterFinalDraft: async (ctx) => {
              await ctx.pasteText(path.join(ctx.cwd, "sample.png"));
              if ((await ctx.waitFor(/\[Image #1\]/, 10_000)) === null) return null;
              await ctx.sendText(` [Attached file: ${path.join(ctx.cwd, "qa-notes.txt")}]`);
              return ctx.waitFor(/qa-notes\.txt\]/, 15_000);
            },
          },
          {
            scenario: "input-after-slash-history-short",
            description:
              "Short 120x12 pane with `/model` history (`❯ /model` + `⎿ Set model to …`) above the input border and attachment text in input box (issue #503)",
            input: "120x12 pane -> /model -> Enter -> send-keys -l '[Attached file: <CWD>/qa-notes.txt]'",
            rows: 12,
            useFakeTurn: false,
            expectedInputBox: {
              kind: "draft",
              text: "[Attached file: /tmp/pmx-workspace/qa-notes.txt]",
            },
            expectedVerifyPasted: {
              text: "[Attached file: /tmp/pmx-workspace/qa-notes.txt]",
              ok: true,
              stripAnsi: true,
            },
            enterFinalDraft: async (ctx) => {
              await ctx.sendText(`[Attached file: ${path.join(ctx.cwd, "qa-notes.txt")}]`);
              return ctx.waitFor(/qa-notes\.txt\]/, 15_000);
            },
          },
          {
            scenario: "input-after-slash-history-mention",
            description:
              "Real `@` file-mention popup (`+ src/app.ts`) open after `/model` history — must still be classified as `completion_menu` (issue #503 counterexample)",
            input: "1 fake turn -> /model -> Enter -> send-keys -l 'look at @src'",
            useFakeTurn: true,
            expectedInputBox: { kind: "completion_menu", menuKind: "mention", text: "look at @src" },
            expectedVerifyPasted: { text: "look at @src", ok: false, reason: "completion_menu", stripAnsi: true },
            enterFinalDraft: async (ctx) => {
              await ctx.sendText("look at @src");
              return ctx.waitFor(/\+ src\/app\.ts/, 15_000);
            },
          },
        ];

        for (const cfg of slashHistoryScenarios) {
          specs.push({
            agent: "claude",
            scenario: cfg.scenario,
            description: `${cfg.description} (ANSI; isolated pre-trusted CLAUDE_CONFIG_DIR + loopback fake API, zero tokens)`,
            expectedStatus: "idle",
            expectedDialog: false,
            expectedInputBox: cfg.expectedInputBox,
            expectedVerifyPasted: cfg.expectedVerifyPasted,
            captureMode: "safe",
            isolatedConfig: true,
            gitInit: true,
            captureAnsi: true,
            input: cfg.input,
            ...(cfg.rows ? { rows: cfg.rows } : {}),
            argv: ["claude"],
            extraEnv: ({ configDir }) => ({
              CLAUDE_CONFIG_DIR: configDir,
              ANTHROPIC_API_KEY: placeholderAnthropicKey,
              CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
              DISABLE_AUTOUPDATER: "1",
            }),
            setup: async ({ cwd, configDir }) => {
              await seedDummyWorkspace(cwd);
              await fsp.writeFile(path.join(cwd, "qa-notes.txt"), "fixture attachment notes\n");
              await fsp.writeFile(path.join(cwd, "sample.png"), TINY_PNG_BYTES);
              await fsp.writeFile(
                path.join(configDir, ".claude.json"),
                JSON.stringify({
                  hasCompletedOnboarding: true,
                  theme: "dark",
                  customApiKeyResponses: { approved: [placeholderAnthropicKey.slice(-20)], rejected: [] },
                  projects: { [cwd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
                }),
              );
              if (cfg.useFakeTurn) {
                const srv = await startFakeAnthropicMessagesServer({}, viewportFillReply);
                slashHistoryFakeServers.set(configDir, srv.close);
                return { extraEnv: { ANTHROPIC_BASE_URL: srv.baseUrl } };
              }
              return undefined;
            },
            teardown: async ({ configDir }) => {
              const close = slashHistoryFakeServers.get(configDir);
              slashHistoryFakeServers.delete(configDir);
              if (close) await close();
            },
            interact: async (ctx) => {
              if ((await ctx.waitFor(/Try "|^❯/m, 30_000)) === null) return null;
              await ctx.waitStable(3000);
              if (cfg.useFakeTurn) {
                await ctx.sendText("fill");
                await ctx.sleep(200);
                await ctx.sendKeys(["Enter"]);
                if ((await ctx.waitFor(/Line 28:/, 20_000)) === null) return null;
                await ctx.waitStable(2000);
              }
              await ctx.sendText("/model");
              await ctx.sleep(300);
              await ctx.sendKeys(["Enter"]);
              if ((await ctx.waitFor(/Select model|enter to save/i, 15_000)) === null) return null;
              await ctx.sendKeys(["Enter"]);
              if ((await ctx.waitFor(/Set model to|Kept model as/i, 15_000)) === null) return null;
              await ctx.waitStable(2000);
              return cfg.enterFinalDraft(ctx);
            },
          });
        }
      }
      {
        const longCommand = [
          ...Array.from({ length: 80 }, (_, i) => `echo line-${String(i).padStart(3, "0")} >> out.txt`),
          "rm -rf build-tail",
        ].join("\n");
        /** @type {Map<string, () => Promise<void>>} */
        const fakeServers = new Map();
        specs.push({
          agent: "claude",
          scenario: "approval-bash-cutoff",
          description:
            "Cut-off 81-line Bash tool approval dialog taller than 120x40 screen (isolated CLAUDE_CONFIG_DIR + local loopback fake Anthropic API, zero tokens, dismissed with Esc)",
          expectedStatus: "blocked",
          expectedDialog: true,
          captureMode: "safe",
          isolatedConfig: true,
          argv: ["claude", "--permission-mode", "default"],
          extraEnv: ({ configDir }) => ({
            CLAUDE_CONFIG_DIR: configDir,
            ANTHROPIC_API_KEY: placeholderAnthropicKey,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            DISABLE_AUTOUPDATER: "1",
          }),
          setup: async ({ cwd, configDir }) => {
            await fsp.writeFile(
              path.join(configDir, ".claude.json"),
              JSON.stringify({
                hasCompletedOnboarding: true,
                theme: "dark",
                customApiKeyResponses: { approved: [placeholderAnthropicKey.slice(-20)], rejected: [] },
                projects: { [cwd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
              }),
            );
            const srv = await startFakeAnthropicMessagesServer(longCommand);
            fakeServers.set(configDir, srv.close);
            return { extraEnv: { ANTHROPIC_BASE_URL: srv.baseUrl } };
          },
          teardown: async ({ configDir }) => {
            const close = fakeServers.get(configDir);
            fakeServers.delete(configDir);
            if (close) await close();
          },
          interact: async ({ sendText, sendKeys, waitFor, capture }) => {
            if ((await waitFor(/Try "|^❯/m, 12_000)) === null) return null;
            await sendText("long");
            await sendKeys(["Enter"]);
            const screen = await waitForDialog(capture, /do you want to proceed\?/i, 20_000);
            if (screen !== null) await sendKeys(["Escape"]);
            return screen;
          },
        });

        // Main-thread Bash approval dialog while a synchronous PermissionRequest hook is still waiting (issue #440).
        // Zero tokens: uses the local loopback fake Anthropic API + an isolated synchronous hook script that records
        // its PID and holds the hook open without writing any decision, then exits 0 with empty stdout on cancel/timeout.
        specs.push({
          agent: "claude",
          scenario: "approval-bash-hook-wait",
          description:
            "Main-thread Bash tool approval dialog captured while a synchronous PermissionRequest hook is actively waiting (isolated CLAUDE_CONFIG_DIR + loopback fake API, zero tokens, dismissed with Esc)",
          expectedStatus: "blocked",
          expectedDialog: true,
          expectedDialogKind: "tool_approval",
          expectedDialogInitialHighlight: "allow",
          expectedInputBox: { kind: "unknown" },
          captureMode: "safe",
          isolatedConfig: true,
          argv: ["claude", "--permission-mode", "manual"],
          extraEnv: ({ configDir }) => ({
            CLAUDE_CONFIG_DIR: configDir,
            ANTHROPIC_API_KEY: placeholderAnthropicKey,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            DISABLE_AUTOUPDATER: "1",
          }),
          setup: async ({ cwd, configDir }) => {
            await fsp.writeFile(
              path.join(configDir, ".claude.json"),
              JSON.stringify({
                hasCompletedOnboarding: true,
                theme: "dark",
                customApiKeyResponses: { approved: [placeholderAnthropicKey.slice(-20)], rejected: [] },
                projects: { [cwd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
              }),
            );
            const markerPath = path.join(configDir, "hook-active.pid");
            const hookScriptPath = path.join(configDir, "perm-hook-wait.mjs");
            // Synchronous hook: drains stdin, writes its PID marker, waits up to 20s, and ALWAYS exits 0 with empty stdout.
            const hookSource = [
              'import fs from "node:fs";',
              `fs.writeFileSync(${JSON.stringify(markerPath)}, String(process.pid), "utf8");`,
              'process.stdin.resume();',
              'const done = () => process.exit(0);',
              'process.on("SIGTERM", done);',
              'process.on("SIGINT", done);',
              'setTimeout(done, 20_000);',
            ].join("\n");
            await fsp.writeFile(hookScriptPath, `${hookSource}\n`, { mode: 0o700 });
            const hookCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(hookScriptPath)}`;
            await fsp.writeFile(
              path.join(configDir, "settings.json"),
              JSON.stringify(
                {
                  hooks: {
                    PermissionRequest: [
                      {
                        matcher: "",
                        hooks: [{ type: "command", command: hookCmd, timeout: 150 }],
                      },
                    ],
                  },
                },
                null,
                2,
              ),
            );
            const srv = await startFakeAnthropicMessagesServer({
              bash: [{ name: "Bash", input: { command: "touch PASEO_TUI_FIXTURE.txt", description: "Create empty file PASEO_TUI_FIXTURE.txt" } }],
            });
            fakeServers.set(configDir, srv.close);
            return { extraEnv: { ANTHROPIC_BASE_URL: srv.baseUrl } };
          },
          teardown: async ({ configDir }) => {
            const close = fakeServers.get(configDir);
            fakeServers.delete(configDir);
            if (close) await close();
          },
          interact: async ({ configDir, sendText, sendKeys, sleep, waitFor, capture }) => {
            if ((await waitFor(/Try "|^❯/m, 12_000)) === null) return null;
            await sendText("bash");
            await sendKeys(["Enter"]);
            const markerPath = path.join(configDir, "hook-active.pid");
            const screen = await waitForDialog(capture, /do you want to proceed\?/i, 20_000);
            if (screen === null) return null;
            // Verify the synchronous PermissionRequest hook actually fired and is STILL alive during capture.
            let hookPid = 0;
            const markerDeadline = Date.now() + 5000;
            while (Date.now() < markerDeadline) {
              const raw = await fsp.readFile(markerPath, "utf8").catch(() => "");
              const parsed = Number.parseInt(raw.trim(), 10);
              if (Number.isFinite(parsed) && parsed > 0) {
                hookPid = parsed;
                break;
              }
              await sleep(100);
            }
            if (hookPid <= 0) {
              await sendKeys(["Escape"]);
              throw new Error("claude/approval-bash-hook-wait: synchronous PermissionRequest hook marker never appeared");
            }
            try {
              process.kill(hookPid, 0);
            } catch {
              await sendKeys(["Escape"]);
              throw new Error(`claude/approval-bash-hook-wait: PermissionRequest hook PID ${hookPid} exited before capture`);
            }
            // Capture while the synchronous hook is actively holding open, then dismiss with Esc.
            const liveScreen = await capture();
            await sendKeys(["Escape"]);
            return liveScreen;
          },
        });

        // Background shell footer (issue #543): the model "runs" `sleep 900` with `run_in_background`, so the composer
        // footer shows `· N shell(s) · ↓ to manage`. Zero tokens (loopback fake API); `Bash(sleep:*)` is allowed in the
        // isolated `settings.json` so no approval dialog interrupts. Claude Code stops its background shells on exit.
        /**
         * @param {string} scenario
         * @param {string} description
         * @param {string} trigger
         * @param {number} shells
         * @param {RegExp} waitPattern
         * @param {{ argv?: string[]; command?: string; afterShells?: RegExp; cols?: number; draft?: string; statusLine?: string; agent?: boolean; monitor?: boolean }} [cfg]
         * @returns {ScenarioSpec}
         */
        const claudeBackgroundShellScenario = (scenario, description, trigger, shells, waitPattern, cfg = {}) => ({
          agent: "claude",
          scenario,
          description,
          expectedStatus: "idle",
          expectedDialog: false,
          captureMode: "safe",
          isolatedConfig: true,
          ...(cfg.cols ? { cols: cfg.cols } : {}),
          argv: cfg.argv ?? ["claude", "--permission-mode", "default"],
          extraEnv: ({ configDir }) => ({
            CLAUDE_CONFIG_DIR: configDir,
            ANTHROPIC_API_KEY: placeholderAnthropicKey,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            DISABLE_AUTOUPDATER: "1",
          }),
          setup: async ({ cwd, configDir }) => {
            await fsp.writeFile(
              path.join(configDir, ".claude.json"),
              JSON.stringify({
                hasCompletedOnboarding: true,
                theme: "dark",
                customApiKeyResponses: { approved: [placeholderAnthropicKey.slice(-20)], rejected: [] },
                projects: { [cwd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
              }),
            );
            await fsp.writeFile(
              path.join(configDir, "settings.json"),
              JSON.stringify(
                {
                  permissions: { allow: ["Bash(sleep:*)", ...(cfg.monitor ? ["Monitor"] : [])] },
                  ...(cfg.statusLine ? { statusLine: { type: "command", command: cfg.statusLine } } : {}),
                },
                null,
                2,
              ),
            );
            const srv = await startFakeAnthropicMessagesServer({
              [trigger]: [
                ...Array.from({ length: shells }, (_, i) => ({
                  name: "Bash",
                  input: { command: cfg.command ?? "sleep 900", description: `Background sleep ${i + 1}`, run_in_background: true },
                })),
                ...(cfg.agent
                  ? [{ name: "Agent", input: { description: "Background agent", prompt: "subwork", subagent_type: "general-purpose", run_in_background: true } }]
                  : []),
                ...(cfg.monitor ? [{ name: "Monitor", input: { command: "sleep 900", description: "Background monitor", timeout_ms: 900_000 } }] : []),
              ],
              // The background agent stays busy in a foreground command of its own.
              ...(cfg.agent ? { subwork: [{ name: "Bash", input: { command: "sleep 600", description: "Agent sleep", timeout: 600_000 } }] } : {}),
            });
            fakeServers.set(configDir, srv.close);
            return { extraEnv: { ANTHROPIC_BASE_URL: srv.baseUrl } };
          },
          teardown: async ({ configDir }) => {
            const close = fakeServers.get(configDir);
            fakeServers.delete(configDir);
            if (close) await close();
          },
          interact: async ({ sendText, sendKeys, sleep, waitFor, capture }) => {
            if ((await waitFor(/Try "|^❯/m, 12_000)) === null) return null;
            await sendText(trigger);
            await sendKeys(["Enter"]);
            const screen = await waitForDialog(capture, waitPattern, 30_000);
            if (screen !== null && cfg.draft) {
              // Unsent draft in the composer (Enter is never pressed): the footer can change while one is typed.
              await sendText(cfg.draft);
              await sleep(1500);
              return capture();
            }
            if (screen === null || !cfg.afterShells) return screen;
            // The short-lived shell exits by itself; capture once the footer has dropped its shell segment.
            return waitForDialog(capture, cfg.afterShells, 30_000);
          },
        });
        specs.push(
          claudeBackgroundShellScenario(
            "background-shell-one",
            "Idle composer with one background shell (`sleep 900`, run_in_background) running: footer shows `· 1 shell · ↓ to manage` (isolated CLAUDE_CONFIG_DIR + loopback fake API, zero tokens)",
            "bg",
            1,
            /· 1 shell\b/,
          ),
          claudeBackgroundShellScenario(
            "background-shell-two",
            "Idle composer with two background shells running: plural footer `· 2 shells · ↓ to manage` (isolated CLAUDE_CONFIG_DIR + loopback fake API, zero tokens)",
            "bg2",
            2,
            /· 2 shells\b/,
          ),
          claudeBackgroundShellScenario(
            "background-shell-accept-edits",
            "Idle composer with one background shell under `--permission-mode acceptEdits`: footer `⏵⏵ accept edits on · 1 shell · ↓ to manage` (isolated CLAUDE_CONFIG_DIR + loopback fake API, zero tokens)",
            "bg",
            1,
            /· 1 shell\b/,
            { argv: ["claude", "--permission-mode", "acceptEdits"] },
          ),
          claudeBackgroundShellScenario(
            "background-shell-two-narrow",
            "Two background shells in a 40-column pane: the footer is cut with `…` after the mode, shell and agents segments (isolated CLAUDE_CONFIG_DIR + loopback fake API, zero tokens)",
            "bg2",
            2,
            /· 2 shells\b/,
            { cols: 40 },
          ),
          claudeBackgroundShellScenario(
            "background-shell-draft",
            "One background shell running while an unsent draft is typed in the composer (Enter never pressed): footer with a draft present (isolated CLAUDE_CONFIG_DIR + loopback fake API, zero tokens)",
            "bg",
            1,
            /· 1 shell\b/,
            { draft: "explain how reconnect backoff works" },
          ),
          claudeBackgroundShellScenario(
            "background-shell-gone",
            "Idle composer after a short-lived background shell (`sleep 3`) has exited on its own: the footer is back to the plain mode line, no shell segment (isolated CLAUDE_CONFIG_DIR + loopback fake API, zero tokens)",
            "bg",
            1,
            /· 1 shell\b/,
            { command: "sleep 3", afterShells: /(?:manual mode on|plan mode on|accept edits on) · (?!\d+ shells?\b)/ },
          ),
          claudeBackgroundShellScenario(
            "background-shell-statusline",
            "One background shell with a one-row custom `statusLine`: the status line sits between the composer and the `· 1 shell` mode line (isolated CLAUDE_CONFIG_DIR + loopback fake API, zero tokens)",
            "bg",
            1,
            /model │ ctx 10%[\s\S]*· 1 shell\b/,
            { statusLine: "printf 'model │ ctx 10%% │ 5h 20%% │ project main'" },
          ),
          claudeBackgroundShellScenario(
            "background-shell-statusline-rows",
            "Two background shells with a three-row custom `statusLine` above the mode line (isolated CLAUDE_CONFIG_DIR + loopback fake API, zero tokens)",
            "bg2",
            2,
            /third row[\s\S]*· 2 shells\b/,
            { statusLine: "printf 'model │ ctx 10%%\\n5h 20%% · 7d 30%%\\nthird row'" },
          ),
          claudeBackgroundShellScenario(
            "background-tasks-mixed",
            "One background agent and one background shell after the main turn ended: the footer names only the total, `· 2 background tasks` (isolated CLAUDE_CONFIG_DIR + loopback fake API, zero tokens)",
            "mix",
            1,
            /Waiting for 1 background agent[\s\S]*· 2 background tasks\b/,
            { agent: true },
          ),
          claudeBackgroundShellScenario(
            "background-agent-only",
            "One background agent and no shell after the main turn ended (isolated CLAUDE_CONFIG_DIR + loopback fake API, zero tokens)",
            "solo",
            0,
            /Waiting for 1 background agent/,
            { agent: true },
          ),
          claudeBackgroundShellScenario(
            "background-monitor-one",
            "Idle composer after the turn ended with one monitor running: footer `· 1 monitor · ↓ to manage` (isolated CLAUDE_CONFIG_DIR + loopback fake API, zero tokens)",
            "watch",
            0,
            /1 monitor still running[\s\S]*· 1 monitor\b/,
            { monitor: true },
          ),
          claudeBackgroundShellScenario(
            "background-shell-monitor",
            "One background shell and one monitor after the turn ended: footer `· 1 shell, 1 monitor · ↓ to manage` (isolated CLAUDE_CONFIG_DIR + loopback fake API, zero tokens)",
            "both",
            1,
            /1 shell, 1 monitor still running[\s\S]*· 1 shell, 1 monitor\b/,
            { monitor: true },
          ),
        );

        // Tall footers (issue #546 item 8): the status classifier must know an idle composer under a `statusLine` of any
        // height, and a running turn under the same one. Zero tokens (loopback fake API).
        /**
         * @param {string} scenario
         * @param {string} description
         * @param {{ mode?: string; statusLine: string; running?: boolean }} cfg
         * @returns {ScenarioSpec}
         */
        const claudeFooterScenario = (scenario, description, cfg) => ({
          ...claudeBackgroundShellScenario(scenario, description, "run", 1, /unused/, {
            statusLine: cfg.statusLine,
            argv: ["claude", "--permission-mode", cfg.mode ?? "default"],
          }),
          expectedStatus: cfg.running ? "working" : "idle",
          interact: async ({ sendText, sendKeys, sleep, waitFor, capture }) => {
            if ((await waitFor(/last status row/, 12_000)) === null) return null;
            if (!cfg.running) {
              await sleep(3_000);
              return capture();
            }
            // A foreground `sleep 900`: the turn stays open with its spinner.
            await sendText("run");
            await sendKeys(["Enter"]);
            return waitForDialog(capture, /esc to interrupt/, 30_000);
          },
          ...(cfg.running
            ? {
                setup: async ({ cwd, configDir }) => {
                  await fsp.writeFile(
                    path.join(configDir, ".claude.json"),
                    JSON.stringify({
                      hasCompletedOnboarding: true,
                      theme: "dark",
                      customApiKeyResponses: { approved: [placeholderAnthropicKey.slice(-20)], rejected: [] },
                      projects: { [cwd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
                    }),
                  );
                  await fsp.writeFile(
                    path.join(configDir, "settings.json"),
                    JSON.stringify({
                      permissions: { allow: ["Bash(sleep:*)"] },
                      statusLine: { type: "command", command: cfg.statusLine },
                    }),
                  );
                  const srv = await startFakeAnthropicMessagesServer({
                    run: [{ name: "Bash", input: { command: "sleep 900", description: "Foreground sleep" } }],
                  });
                  fakeServers.set(configDir, srv.close);
                  return { extraEnv: { ANTHROPIC_BASE_URL: srv.baseUrl } };
                },
              }
            : {}),
        });
        const tallStatusLine = "printf 'row 1 ctx 10%%\\nrow 2\\nrow 3\\nrow 4\\nrow 5\\nlast status row'";
        specs.push(
          claudeFooterScenario(
            "statusline-tall",
            "Idle composer above a six-row custom `statusLine`, so seven rows sit below the input box (isolated CLAUDE_CONFIG_DIR + loopback fake API, zero tokens)",
            { statusLine: tallStatusLine },
          ),
          claudeFooterScenario(
            "statusline-tall-working",
            "A running foreground command under the same six-row `statusLine`: spinner above the composer, `esc to interrupt` on the mode line (isolated CLAUDE_CONFIG_DIR + loopback fake API, zero tokens)",
            { statusLine: tallStatusLine, running: true },
          ),
          claudeFooterScenario(
            "mode-dont-ask",
            "Idle composer under `--permission-mode dontAsk`: mode line `⏵⏵ don't ask on` (isolated CLAUDE_CONFIG_DIR + loopback fake API, zero tokens)",
            { mode: "dontAsk", statusLine: "printf 'model ctx 10%%\\nlast status row'" },
          ),
        );

        // An input box that scrolled inside itself (#583): the status classifier must know the idle one and must not take
        // one typed into during a running turn for idle. Zero tokens (loopback fake API, a stream that never ends).
        /**
         * @param {string} scenario
         * @param {string} description
         * @param {{ running?: boolean; cols?: number; mode?: string; statusLine?: string }} cfg
         * @returns {ScenarioSpec}
         */
        const claudeScrolledScenario = (scenario, description, cfg) => ({
          ...claudeBackgroundShellScenario(scenario, `${description} (isolated CLAUDE_CONFIG_DIR + loopback fake API, zero tokens)`, "run", 1, /unused/, {
            argv: ["claude", "--permission-mode", cfg.mode ?? "default"],
          }),
          expectedStatus: cfg.running ? "working" : "idle",
          captureAnsi: true,
          cols: cfg.cols ?? 80,
          rows: 24,
          setup: async ({ cwd, configDir }) => {
            await fsp.writeFile(
              path.join(configDir, ".claude.json"),
              JSON.stringify({
                hasCompletedOnboarding: true,
                theme: "dark",
                customApiKeyResponses: { approved: [placeholderAnthropicKey.slice(-20)], rejected: [] },
                projects: { [cwd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
              }),
            );
            await fsp.writeFile(
              path.join(configDir, "settings.json"),
              JSON.stringify({
                // One verb: some of the CLI's own have accents the classifier's unchanged-screen spinner check misses.
                spinnerVerbs: { mode: "replace", verbs: ["Working"] },
                ...(cfg.statusLine ? { statusLine: { type: "command", command: cfg.statusLine } } : {}),
              }),
            );
            const srv = await startFakeAnthropicMessagesServer({}, "partial answer", { hold: cfg.running === true });
            fakeServers.set(configDir, srv.close);
            return { extraEnv: { ANTHROPIC_BASE_URL: srv.baseUrl } };
          },
          interact: async ({ sendText, sendKeys, sleep, waitFor, capture }) => {
            if ((await waitFor(/Try "|^❯/m, 12_000)) === null) return null;
            await sleep(3_000);
            if (cfg.running) {
              await sendText("run");
              await sendKeys(["Enter"]);
              if ((await waitFor(/^\S\s+\S[^\n]*…/m, 15_000)) === null) return null;
            }
            await sendText(SCROLLED_SINGLE_LINE_TEXT);
            if (!cfg.running) return waitForDialog(capture, /↑\s*\d+\s+more/, 20_000);
            // Take a frame whose spinner glyph an unchanged screen is read by: not every one of the animation is.
            const deadline = Date.now() + 20_000;
            while (Date.now() < deadline) {
              const screen = await capture();
              const text = screen.replace(/\x1b\[[0-9;]*m/g, "");
              if (/↑ \d+ more/.test(text) && text.includes("_END700") && /^[·✢✳✶✻✽] Working…/m.test(text)) return screen;
              await sleep(200);
            }
            return null;
          },
        });
        specs.push(
          claudeScrolledScenario("composer-scrolled-statusline", "Idle input box scrolled under `↑ N more`, above a two-row custom `statusLine`, not submitted", {
            statusLine: "printf 'model ctx 10%%\\nlast status row'",
          }),
          claudeScrolledScenario("composer-scrolled-working", "A scrolled draft typed during a running turn, not submitted", {
            running: true,
          }),
          claudeScrolledScenario("composer-scrolled-working-narrow", "The same in a 30-column pane, where rows wrap and hints are cut short", {
            running: true,
            cols: 30,
            mode: "acceptEdits",
          }),
        );

        // Safe-mode zero-token Claude Code AskUserQuestion TUI fixtures (local loopback fake Anthropic API).
        /**
         * @param {string} scenario
         * @param {string} description
         * @param {Record<string, unknown>} toolInput
         * @param {{
         *   cols?: number;
         *   rows?: number;
         *   waitPattern?: RegExp;
         *   extraEnv?: Record<string, string>;
         *   afterOpen?: (ctx: InteractContext) => Promise<string | null>;
         * }} [cfg]
         * @returns {ScenarioSpec}
         */
        const claudeQuestionScenario = (scenario, description, toolInput, cfg = {}) => ({
          agent: "claude",
          scenario,
          description,
          expectedStatus: "blocked",
          expectedDialog: false,
          expectedInputBox: { kind: "unknown" },
          captureMode: "safe",
          isolatedConfig: true,
          ...(cfg.cols ? { cols: cfg.cols } : {}),
          ...(cfg.rows ? { rows: cfg.rows } : {}),
          argv: ["claude", "--permission-mode", "default"],
          extraEnv: ({ configDir }) => ({
            CLAUDE_CONFIG_DIR: configDir,
            ANTHROPIC_API_KEY: placeholderAnthropicKey,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            DISABLE_AUTOUPDATER: "1",
            ...(cfg.extraEnv ?? {}),
          }),
          setup: async ({ cwd, configDir }) => {
            await fsp.writeFile(
              path.join(configDir, ".claude.json"),
              JSON.stringify({
                hasCompletedOnboarding: true,
                theme: "dark",
                customApiKeyResponses: { approved: [placeholderAnthropicKey.slice(-20)], rejected: [] },
                projects: { [cwd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
              }),
            );
            const srv = await startFakeAnthropicMessagesServer({
              ask: [{ name: "AskUserQuestion", input: toolInput }],
            });
            fakeServers.set(configDir, srv.close);
            return { extraEnv: { ANTHROPIC_BASE_URL: srv.baseUrl } };
          },
          teardown: async ({ configDir }) => {
            const close = fakeServers.get(configDir);
            fakeServers.delete(configDir);
            if (close) await close();
          },
          interact: async (ctx) => {
            if ((await ctx.waitFor(/Try "|^❯/m, 12_000)) === null) return null;
            await ctx.sendText("ask");
            await ctx.sendKeys(["Enter"]);
            let screen = await waitForDialog(ctx.capture, cfg.waitPattern ?? /esc to cancel/i, 20_000);
            if (screen === null) return null;
            if (cfg.afterOpen) {
              screen = await cfg.afterOpen(ctx);
              if (screen === null) return null;
            }
            await ctx.sendKeys(["Escape"]);
            return screen;
          },
        });

        const singleSelectQuestionInput = {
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
        };

        specs.push(
          claudeQuestionScenario(
            "question-single-select",
            "Single-question single-select AskUserQuestion dialog with option descriptions and initial cursor on option 1 (loopback fake API, zero tokens)",
            singleSelectQuestionInput,
            { waitPattern: /Which database should we use for local storage\?/ },
          ),
          claudeQuestionScenario(
            "question-wrapped",
            "Single-question single-select AskUserQuestion with long multi-line wrapped question (│ prefix), wrapped option labels, and wrapped descriptions (loopback fake API, zero tokens)",
            {
              questions: [
                {
                  question:
                    "Which schema migration strategy should we apply across the primary database and read replicas while keeping zero-downtime backwards compatibility with running workers?",
                  header: "Migration",
                  options: [
                    {
                      label:
                        "Expand-and-contract dual-write rollout across two coordinated releases with automated row-level backfill verification and checksum validation",
                      description:
                        "Add nullable columns first, backfill historical rows in throttled batches, deploy dual-reading consumers, and drop legacy columns after confirming zero errors.",
                    },
                    {
                      label:
                        "Shadow table rebuild with online trigger replication and atomic metadata rename during low traffic",
                      description:
                        "Create a clean destination table, mirror writes via triggers, copy existing rows incrementally, and swap table names inside a brief lock.",
                    },
                  ],
                  multiSelect: false,
                },
              ],
            },
            { waitPattern: /Expand-and-contract dual-write rollout/ },
          ),
          claudeQuestionScenario(
            "question-overflow",
            "Single-question single-select AskUserQuestion overflowing a 120x14 pane with scroll indicator (↓) and `+2 more options` (loopback fake API, zero tokens)",
            {
              questions: [
                {
                  question: "Which database should we use for local storage?",
                  header: "Database",
                  options: [
                    { label: "SQLite", description: "Lightweight embedded single-file database" },
                    { label: "PostgreSQL", description: "Full-featured relational database server" },
                    { label: "DuckDB", description: "In-process analytical SQL database" },
                    { label: "LibSQL", description: "SQLite fork with embedded replicas" },
                  ],
                  multiSelect: false,
                },
              ],
            },
            { rows: 14, waitPattern: /\+\d+ more options/ },
          ),
          claudeQuestionScenario(
            "question-multi-question",
            "Multi-question AskUserQuestion dialog with 2 question tabs plus Submit tab (`←/→ to switch` footer; loopback fake API, zero tokens)",
            {
              questions: [
                {
                  question: "Which database should we use?",
                  header: "Database",
                  options: [
                    { label: "SQLite", description: "Embedded single-file DB" },
                    { label: "PostgreSQL", description: "Client-server relational DB" },
                  ],
                  multiSelect: false,
                },
                {
                  question: "Which test runner should we configure?",
                  header: "Testing",
                  options: [
                    { label: "Vitest", description: "Fast Vite-native test runner" },
                    { label: "Node test", description: "Built-in node:test runner" },
                  ],
                  multiSelect: false,
                },
              ],
            },
            { waitPattern: /←\/→ to switch/ },
          ),
          claudeQuestionScenario(
            "question-submit-short",
            "Submit page of a 3-question AskUserQuestion in a 47x11 pane: the top is cut off (`↑ N more lines`), a wrapped rest of the tab list leads, and the footer is `enter to select · esc to cancel` (loopback fake API, zero tokens)",
            NARROW_MULTI_QUESTION_INPUT,
            {
              cols: 47,
              rows: 11,
              waitPattern: /SQLite/,
              afterOpen: async ({ sendKeys, sleep, waitFor }) => {
                await sendKeys(["Enter"]);
                if ((await waitFor(/Vitest/, 10_000)) === null) return null;
                await sleep(300);
                await sendKeys(["Enter"]);
                if ((await waitFor(/Managed container/, 10_000)) === null) return null;
                await sleep(300);
                await sendKeys(["Enter"]);
                return waitFor(/Submit answers[\s\S]*esc to cancel/, 10_000);
              },
            },
          ),
          claudeQuestionScenario(
            "question-overflow-narrow",
            "Single-question single-select AskUserQuestion in a 45x12 pane: wrapped question cut off at the top and options hidden below (`↑ N more lines · +N more option`), footer `enter to select · esc to cancel` (loopback fake API, zero tokens)",
            {
              questions: [
                {
                  question:
                    "Which schema migration strategy should we apply across the primary database and read replicas while keeping zero-downtime backwards compatibility with running workers?",
                  header: "Migration",
                  options: [
                    { label: "Expand and contract", description: "Add nullable columns first, backfill rows in batches, and drop the legacy columns last" },
                    { label: "Shadow table", description: "Mirror writes into a clean table and swap the names inside a brief lock" },
                  ],
                  multiSelect: false,
                },
              ],
            },
            { cols: 45, rows: 12, waitPattern: /more opt/ },
          ),
          claudeQuestionScenario(
            "question-multi-select",
            "Multi-select (`multiSelect: true`) AskUserQuestion dialog with `[ ]` checkboxes, Submit row, and `space to toggle` footer (loopback fake API, zero tokens)",
            {
              questions: [
                {
                  question: "Which features should we enable?",
                  header: "Features",
                  options: [
                    { label: "Logging", description: "Structured JSON log output" },
                    { label: "Metrics", description: "Prometheus counters and histograms" },
                    { label: "Tracing", description: "OpenTelemetry span export" },
                  ],
                  multiSelect: true,
                },
              ],
            },
            { waitPattern: /space to toggle/ },
          ),
          claudeQuestionScenario(
            "question-other-cursor",
            "Single-question single-select AskUserQuestion with cursor moved onto `Type something else` free-text option (footer switches to `enter to submit · ctrl+g to edit in Vim`; loopback fake API, zero tokens)",
            singleSelectQuestionInput,
            {
              waitPattern: /Which database should we use for local storage\?/,
              afterOpen: async ({ sendKeys, sleep, waitFor }) => {
                await sendKeys(["Down"]);
                await sleep(200);
                await sendKeys(["Down"]);
                await sleep(200);
                await sendKeys(["Down"]);
                return waitFor(/❯\s*4\.\s*Type something else/, 10_000);
              },
            },
          ),
          claudeQuestionScenario(
            "question-other-cursor-nano",
            "Single-question single-select AskUserQuestion with EDITOR=nano and cursor moved onto `Type something else` (`enter to submit · ctrl+g to edit in nano`; loopback fake API, zero tokens)",
            singleSelectQuestionInput,
            {
              extraEnv: { EDITOR: "nano" },
              waitPattern: /Which database should we use for local storage\?/,
              afterOpen: async ({ sendKeys, sleep, waitFor }) => {
                await sendKeys(["Down"]);
                await sleep(200);
                await sendKeys(["Down"]);
                await sleep(200);
                await sendKeys(["Down"]);
                return waitFor(/❯\s*4\.\s*Type something else/, 10_000);
              },
            },
          ),
          claudeQuestionScenario(
            "question-other-cursor-vscode",
            "Single-question single-select AskUserQuestion with EDITOR='code --wait' and cursor moved onto `Type something else` (`enter to submit · ctrl+g to edit in VS Code`; loopback fake API, zero tokens)",
            singleSelectQuestionInput,
            {
              extraEnv: { EDITOR: "code --wait" },
              waitPattern: /Which database should we use for local storage\?/,
              afterOpen: async ({ sendKeys, sleep, waitFor }) => {
                await sendKeys(["Down"]);
                await sleep(200);
                await sendKeys(["Down"]);
                await sleep(200);
                await sendKeys(["Down"]);
                return waitFor(/❯\s*4\.\s*Type something else/, 10_000);
              },
            },
          ),
          claudeQuestionScenario(
            "question-wrapped-cjk",
            "Single-question single-select AskUserQuestion with wrapped long Chinese question (>60 CJK chars) and wrapped long Chinese option labels (loopback fake API, zero tokens)",
            {
              questions: [
                {
                  question:
                    "我们应该在主数据库和所有只读副本之间采用哪种模式迁移策略，以在保持正在运行的工作进程向后兼容的同时实现零停机发布并保证全量数据一致性？",
                  header: "迁移策略",
                  options: [
                    {
                      label:
                        "采用双写扩展与收缩分阶段滚动发布方案并在两次协同发布窗口之间持续执行自动化行级历史数据回填校验与全量摘要校验和验证机制",
                      description:
                        "先添加可空列并分批回填历史数据，再部署双读消费者，确认零错误后再清理旧列。",
                    },
                    {
                      label:
                        "通过在线触发器增量同步构建独立影子目标表并在业务低峰期执行原子元数据重命名切换同时保留快速回滚通道与实时延迟监控告警",
                      description:
                        "创建全新目标表并通过触发器镜像写入，增量复制历史行后在极短锁窗口内交换表名。",
                    },
                  ],
                  multiSelect: false,
                },
              ],
            },
            { waitPattern: /采用双写扩展与收缩分阶段滚动发布方案/ },
          ),
        );
      }
      {
        /**
         * Safe-mode zero-token Claude slash-panel captures (e.g. `/config`, `/status`) using
         * isolated `CLAUDE_CONFIG_DIR` + placeholder API key (local UI panels, zero network/LLM calls).
         * @param {string} scenario
         * @param {string} description
         * @param {{ cols: number; rows: number; command: string; afterOpenText?: string; waitPattern: RegExp }} opts
         * @returns {ScenarioSpec}
         */
        const claudePanelScenario = (scenario, description, opts) => ({
          agent: "claude",
          scenario,
          description,
          expectedStatus: "idle",
          expectedDialog: false,
          captureMode: "safe",
          isolatedConfig: true,
          captureAnsi: true,
          cols: opts.cols,
          rows: opts.rows,
          argv: ["claude", "--bare"],
          extraEnv: ({ configDir }) => ({
            CLAUDE_CONFIG_DIR: configDir,
            ANTHROPIC_API_KEY: placeholderAnthropicKey,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            DISABLE_AUTOUPDATER: "1",
          }),
          setup: async ({ cwd, configDir }) => {
            await fsp.writeFile(
              path.join(configDir, ".claude.json"),
              JSON.stringify({
                hasCompletedOnboarding: true,
                customApiKeyResponses: { approved: [placeholderAnthropicKey.slice(-20)], rejected: [] },
                projects: { [cwd]: { hasTrustDialogAccepted: true, hasTrustDialogHooksAccepted: true } },
              }),
            );
          },
          interact: async (ctx) => {
            const ready = await ctx.waitFor(/\? for shortcuts|^❯/m, 12_000);
            if (ready === null) return null;
            await ctx.sleep(250);
            await ctx.sendText(opts.command);
            await ctx.sleep(300);
            await ctx.sendKeys(["Enter"]);
            const opened = await ctx.waitFor(/Settings\s+Status\s+Config\s+Usage\s+Stats/, 8_000);
            if (opened === null) return null;
            if (opts.afterOpenText) {
              await ctx.sendText(opts.afterOpenText);
              await ctx.sleep(400);
            }
            const settled = await ctx.waitFor(opts.waitPattern, 5_000);
            return settled ?? ctx.capture();
          },
        });
        specs.push(
          claudePanelScenario(
            "slash-config-collapsed-80x24",
            "Claude /config panel at 80x24 with collapsed settings list and `esc to go back` search-focus footer (safe mode, zero tokens)",
            { cols: 80, rows: 24, command: "/config", waitPattern: /esc to go back/i },
          ),
          claudePanelScenario(
            "slash-config-search-80x24",
            "Claude /config panel at 80x24 with matching search query `auto` and `esc to clear` footer (safe mode, zero tokens)",
            { cols: 80, rows: 24, command: "/config", afterOpenText: "auto", waitPattern: /esc to clear/i },
          ),
          claudePanelScenario(
            "slash-config-no-results-80x24",
            "Claude /config panel at 80x24 with non-matching search query and `esc to clear` footer (safe mode, zero tokens)",
            {
              cols: 80,
              rows: 24,
              command: "/config",
              afterOpenText: "zzznomatch",
              waitPattern: /No settings match/i,
            },
          ),
          claudePanelScenario(
            "slash-config-short-80x12",
            "Claude /config panel in short 80x12 viewport where footer scrolls off leaving top `▔` border and tab header (safe mode, zero tokens)",
            { cols: 80, rows: 12, command: "/config", waitPattern: /↓ \d+ more/i },
          ),
          claudePanelScenario(
            "slash-config-expanded-120x70",
            "Claude /config panel at 120x70 with all settings expanded and `esc to go back` search-focus footer (safe mode, zero tokens)",
            { cols: 120, rows: 70, command: "/config", waitPattern: /esc to go back/i },
          ),
          claudePanelScenario(
            "slash-status-80x24",
            "Claude /status panel at 80x24 where footer scrolls off leaving top `▔` border and tab header (safe mode, zero tokens)",
            { cols: 80, rows: 24, command: "/status", waitPattern: /Version:/i },
          ),
        );
      }
      if (includePrompts) {
        /**
         * Opt-in LLM-backed Claude tool-approval capture in an isolated, pre-trusted CLAUDE_CONFIG_DIR. The dialog is
         * dismissed with Esc right after capture, so the tool never runs.
         * @param {string} scenario
         * @param {string} description
         * @param {string} prompt
         * @param {RegExp} dialogPattern
         * @returns {ScenarioSpec}
         */
        const claudeApprovalScenario = (scenario, description, prompt, dialogPattern) => ({
          agent: "claude",
          scenario,
          description,
          expectedStatus: "blocked",
          expectedDialog: true,
          expectedDialogKind: "tool_approval",
          expectedDialogInitialHighlight: "allow",
          expectedInputBox: { kind: "unknown" },
          captureMode: "prompts",
          isolatedConfig: true,
          argv: ["claude", "--model", "haiku", "--permission-mode", "manual"],
          extraEnv: ({ configDir }) => ({
            CLAUDE_CONFIG_DIR: configDir,
            ...(resolveHostClaudeAuth()?.env ?? {}),
          }),
          secrets: () => resolveHostClaudeAuth()?.secrets ?? [],
          setup: async ({ cwd, configDir }) => {
            const auth = resolveHostClaudeAuth();
            if (!auth) {
              throw new Error("no usable Claude auth found (set ANTHROPIC_API_KEY / CLAUDE_CODE_OAUTH_TOKEN or log in)");
            }
            await fsp.writeFile(
              path.join(configDir, ".claude.json"),
              JSON.stringify({
                hasCompletedOnboarding: true,
                ...(auth.apiKey ? { customApiKeyResponses: { approved: [auth.apiKey.slice(-20)], rejected: [] } } : {}),
                projects: { [cwd]: { hasTrustDialogAccepted: true } },
              }),
            );
          },
          interact: async ({ sendText, sendKeys, waitStable, capture }) => {
            await waitStable(4000);
            await sendText(prompt);
            await sendKeys(["Enter"]);
            const screen = await waitForDialog(capture, dialogPattern, 90_000);
            if (screen !== null) await sendKeys(["Escape"]);
            return screen;
          },
        });
        specs.push(
          claudeApprovalScenario(
            "approval-bash",
            "Opt-in LLM-backed Bash tool approval dialog (isolated CLAUDE_CONFIG_DIR, host auth via env, dismissed with Esc)",
            "Use the Bash tool to run exactly this command and nothing else: touch PASEO_TUI_FIXTURE.txt",
            /do you want to proceed\?/i,
          ),
          claudeApprovalScenario(
            "approval-write",
            "Opt-in LLM-backed Write tool (new file) approval dialog (isolated CLAUDE_CONFIG_DIR, host auth via env, dismissed with Esc)",
            "Use the Write tool to create the file fixture.txt containing exactly the single line: hi",
            /do you want to (?:create|make this edit to) [^?\n]*\?/i,
          ),
        );
        /**
         * Opt-in live Claude working / slash-command capture in an isolated pre-trusted CLAUDE_CONFIG_DIR.
         * @param {string} scenario
         * @param {string} description
         * @param {string} commandText
         * @param {number} offsetMs
         * @param {{ expectedStatus?: "idle" | "working"; draft?: string; dismissEsc?: number }} [cfg]
         * @returns {ScenarioSpec}
         */
        const claudeLiveScenario = (scenario, description, commandText, offsetMs, cfg = {}) => ({
          agent: "claude",
          scenario,
          description,
          expectedStatus: cfg.expectedStatus ?? "idle",
          expectedDialog: false,
          captureMode: "prompts",
          captureAnsi: true,
          isolatedConfig: true,
          backend: "tmux",
          auth: resolveHostClaudeAuth()?.auth ?? "api_key",
          captureOffsetMs: offsetMs,
          gitInit: true,
          input: cfg.draft ? `${cfg.draft} (typed mid-turn without Enter)` : `${commandText} + Enter`,
          argv: ["claude", "--model", "haiku", "--permission-mode", "auto"],
          extraEnv: ({ configDir }) => ({
            CLAUDE_CONFIG_DIR: configDir,
            ...(resolveHostClaudeAuth()?.env ?? {}),
          }),
          secrets: () => resolveHostClaudeAuth()?.secrets ?? [],
          setup: async ({ cwd, configDir }) => {
            const auth = resolveHostClaudeAuth();
            if (!auth) throw new Error("no usable Claude auth found");
            await seedDummyWorkspace(cwd);
            await fsp.writeFile(
              path.join(configDir, ".claude.json"),
              JSON.stringify({
                hasCompletedOnboarding: true,
                ...(auth.apiKey ? { customApiKeyResponses: { approved: [auth.apiKey.slice(-20)], rejected: [] } } : {}),
                projects: { [cwd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
              }),
            );
          },
          interact: async ({ sendText, sendKeys, sleep, waitFor, capture }) => {
            if ((await waitFor(/Try "|^❯/m, 20_000)) === null) return null;
            await sendText(commandText);
            await sendKeys(["Enter"]);
            await sleep(offsetMs);
            if (cfg.draft) {
              await sendText(cfg.draft);
              await sleep(300);
            }
            const screen = await capture();
            for (let i = 0; i < (cfg.dismissEsc ?? 0); i++) {
              await sendKeys(["Escape"]);
              await sleep(250);
            }
            return screen;
          },
        });
        const claudeWorkingPrompt = "Read README.md and src/app.ts, then count from 1 to 40, one number per line.";
        specs.push(
          claudeLiveScenario("working", "Mid-turn working screen at ~2s in tmux (ANSI; --model haiku)", claudeWorkingPrompt, 2000, {
            expectedStatus: "working",
            dismissEsc: 1,
          }),
          claudeLiveScenario("working-draft", "Mid-turn working screen with unsent draft in tmux (ANSI)", claudeWorkingPrompt, 2000, {
            expectedStatus: "working",
            draft: "follow-up note",
            dismissEsc: 1,
          }),
          claudeLiveScenario("slash-cost-5.0s", "Claude /cost under API-key auth opens Usage panel", "/cost", 5000, { dismissEsc: 1 }),
          claudeLiveScenario("slash-doctor-5.0s", "Claude /doctor triggers an agentic turn", "/doctor", 5000, { expectedStatus: "working", dismissEsc: 1 }),
          claudeLiveScenario("slash-export-5.0s", "Claude /export opens Export picker panel", "/export", 5000, { dismissEsc: 1 }),
          claudeLiveScenario("slash-fast-5.0s", "Claude /fast opens Fast Mode panel", "/fast", 5000, { dismissEsc: 1 }),
          claudeLiveScenario("slash-plan-5.0s", "Claude /plan (no args) toggles plan mode locally", "/plan", 5000),
          claudeLiveScenario("slash-output-style-5.0s", "Claude /output-style (no args) prints styles inline", "/output-style", 5000),
          claudeLiveScenario("slash-agents-5.0s", "Claude /agents prints removal notice inline", "/agents", 5000),
          claudeLiveScenario("slash-mcp-5.0s", "Claude /mcp with 0 servers prints inline notice", "/mcp", 5000),
          claudeLiveScenario("slash-diff-5.0s", "Claude /diff opens floating box above composer", "/diff", 5000, { dismissEsc: 1 }),
          claudeLiveScenario("slash-keybindings-5.0s", "Claude /keybindings spawns external vi", "/keybindings", 5000),
        );
      }
    } else if (agent === "codex") {
      specs.push({
        agent: "codex",
        scenario: "trust-prompt",
        description: "Workspace trust confirmation dialog on startup in an untrusted git repo (isolated CODEX_HOME)",
        expectedStatus: "blocked",
        expectedDialog: true,
        expectedDialogKind: "workspace_trust",
        expectedDialogInitialHighlight: "allow",
        expectedInputBox: { kind: "unknown" },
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
        scenario: "trust-prompt-bg",
        description: "Workspace trust prompt in a terminal that reports its colours: its selection fill starts in the first column (isolated CODEX_HOME)",
        expectedStatus: "blocked",
        expectedDialog: true,
        expectedDialogKind: "workspace_trust",
        expectedDialogInitialHighlight: "allow",
        expectedInputBox: { kind: "unknown" },
        captureMode: "safe",
        isolatedConfig: true,
        gitInit: true,
        windowStyle: "bg=#000000,fg=#dddddd",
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
      for (const step of inputBoxSteps("codex", /^›\s/m)) {
        specs.push({
          agent: "codex",
          scenario: step.scenario,
          description: `${step.description} (ANSI; isolated CODEX_HOME with the temp repo pre-trusted, placeholder API key, Enter never pressed)`,
          expectedStatus: "idle",
          expectedDialog: false,
          expectedInputBox: step.expectedInputBox,
          ...(step.expectedVerifyPasted ? { expectedVerifyPasted: step.expectedVerifyPasted } : {}),
          captureMode: "safe",
          isolatedConfig: true,
          gitInit: true,
          captureAnsi: true,
          input: step.input,
          ...(step.cols ? { cols: step.cols } : {}),
          ...(step.rows ? { rows: step.rows } : {}),
          argv: ["codex", "-c", 'approval_policy="on-request"'],
          extraEnv: ({ configDir }) => ({
            CODEX_HOME: configDir,
            OPENAI_API_KEY: placeholderOpenAiKey,
          }),
          setup: async ({ cwd, configDir }) => {
            await seedDummyWorkspace(cwd);
            await fsp.writeFile(path.join(configDir, "auth.json"), JSON.stringify({ OPENAI_API_KEY: placeholderOpenAiKey }));
            // Pre-trust only the throwaway repo, and skip the update banner so it does not push the composer around.
            await fsp.writeFile(
              path.join(configDir, "config.toml"),
              `check_for_update_on_startup = false\n\n[projects.${JSON.stringify(cwd)}]\ntrust_level = "trusted"\n`,
            );
          },
          interact: step.run,
        });
      }
      specs.push({
        agent: "codex",
        scenario: "slash-resume-80x24",
        description:
          "Codex /resume session picker at 80x24 with space-separated `enter resume   esc exit` footer (safe mode, zero tokens)",
        expectedStatus: "idle",
        expectedDialog: false,
        captureMode: "safe",
        isolatedConfig: true,
        gitInit: true,
        captureAnsi: true,
        cols: 80,
        rows: 24,
        argv: ["codex", "--no-daemon", "-c", 'approval_policy="on-request"'],
        extraEnv: ({ configDir }) => ({
          CODEX_HOME: configDir,
          OPENAI_API_KEY: placeholderOpenAiKey,
        }),
        setup: async ({ cwd, configDir }) => {
          await fsp.writeFile(path.join(configDir, "auth.json"), JSON.stringify({ OPENAI_API_KEY: placeholderOpenAiKey }));
          await fsp.writeFile(
            path.join(configDir, "config.toml"),
            `check_for_update_on_startup = false\n\n[projects.${JSON.stringify(cwd)}]\ntrust_level = "trusted"\n`,
          );
        },
        interact: async (ctx) => {
          const ready = await ctx.waitFor(/\? for shortcuts|^›\s/m, 12_000);
          if (ready === null) return null;
          await ctx.sleep(300);
          await ctx.sendText("/resume");
          await ctx.sleep(300);
          await ctx.sendKeys(["Enter"]);
          const opened = await ctx.waitFor(/enter resume/i, 8_000);
          return opened ?? ctx.capture();
        },
      });
      for (const cfg of [
        {
          scenario: "slash-model",
          description: "Interactive /model selector panel (Select Model and Effort) at 120x40",
          openEffort: false,
        },
        {
          scenario: "slash-model-narrow80",
          description: "Interactive /model selector panel (Select Model and Effort) at 80x24",
          cols: 80,
          rows: 24,
          openEffort: false,
        },
        {
          scenario: "slash-model-effort",
          description: "Interactive /model reasoning-level sub-panel (Select Reasoning Level) at 120x40",
          openEffort: true,
        },
      ]) {
        specs.push({
          agent: "codex",
          scenario: cfg.scenario,
          description: `${cfg.description} (ANSI; isolated pre-trusted CODEX_HOME, placeholder API key, zero tokens, dismissed with Esc)`,
          expectedStatus: "idle",
          expectedDialog: false,
          expectedInputBox: { kind: "unknown" },
          captureMode: "safe",
          isolatedConfig: true,
          gitInit: true,
          captureAnsi: true,
          input: cfg.openEffort ? "/model -> Enter" : "/model",
          ...(cfg.cols ? { cols: cfg.cols } : {}),
          ...(cfg.rows ? { rows: cfg.rows } : {}),
          argv: ["codex", "--no-daemon", "-c", 'approval_policy="on-request"'],
          extraEnv: ({ configDir }) => ({
            CODEX_HOME: configDir,
            OPENAI_API_KEY: placeholderOpenAiKey,
            OPENAI_BASE_URL: "http://127.0.0.1:1/v1",
          }),
          setup: async ({ cwd, configDir }) => {
            await fsp.writeFile(path.join(configDir, "auth.json"), JSON.stringify({ OPENAI_API_KEY: placeholderOpenAiKey }));
            await fsp.writeFile(
              path.join(configDir, "config.toml"),
              `check_for_update_on_startup = false\n\n[projects.${JSON.stringify(cwd)}]\ntrust_level = "trusted"\n`,
            );
          },
          interact: async ({ sendText, sendKeys, sleep, waitFor }) => {
            if ((await waitFor(/Ask Codex to do anything|^›\s/m, 15_000)) === null) return null;
            // Codex disables `/model` briefly until startup completes; wait and retry once if needed.
            await sleep(2000);
            let screen = null;
            for (let attempt = 0; attempt < 2 && screen === null; attempt++) {
              await sendText("/model");
              await sleep(500);
              await sendKeys(["Enter"]);
              screen = await waitFor(/Select Model and Effort[\s\S]*enter select\s*·\s*esc back/i, 6_000);
              if (screen === null) await sleep(2000);
            }
            if (screen === null) return null;
            if (cfg.openEffort) {
              await sendKeys(["Enter"]);
              screen = await waitFor(/Select Reasoning Level for [\s\S]*enter default\s*·\s*s session\s*·\s*esc back/i, 8_000);
              await sendKeys(["Escape"]).catch(() => undefined);
              await sleep(200);
            }
            await sendKeys(["Escape"]).catch(() => undefined);
            return screen;
          },
        });
      }
      if (includePrompts) {
        const authSeed = createHostCodexAuthSeed();
        specs.push({
          agent: "codex",
          scenario: "approval-command",
          description:
            "Opt-in LLM-backed shell command approval dialog (read-only sandbox + on-request approvals, isolated CODEX_HOME seeded with host auth, dismissed with Esc)",
          expectedStatus: "blocked",
          expectedDialog: true,
          expectedDialogKind: "tool_approval",
          expectedDialogInitialHighlight: "allow",
          expectedInputBox: { kind: "unknown" },
          captureMode: "prompts",
          isolatedConfig: true,
          gitInit: false,
          argv: ["codex", "--no-daemon", "--ask-for-approval", "on-request", "--sandbox", "read-only"],
          extraEnv: ({ configDir }) => ({ CODEX_HOME: configDir }),
          secrets: authSeed.secrets,
          setup: authSeed.setup,
          teardown: authSeed.teardown,
          interact: async ({ sendText, sendKeys, waitStable, capture }) => {
            await waitStable(6000);
            await sendText(
              "Run exactly this shell command and nothing else: touch PASEO_TUI_FIXTURE.txt (the sandbox is read-only, so request approval to run it outside the sandbox).",
            );
            // Codex treats a burst of keystrokes as a paste; an Enter inside that burst becomes a newline, not a submit.
            await waitStable(1500);
            await sendKeys(["Enter"]);
            const screen = await waitForDialog(capture, /would you like to run the following command\?/i, 120_000);
            if (screen !== null) await sendKeys(["Escape"]);
            return screen;
          },
        });
        /**
         * Opt-in live Codex working / slash-command capture in an isolated pre-trusted CODEX_HOME.
         * @param {string} scenario
         * @param {string} description
         * @param {string} commandText
         * @param {number} offsetMs
         * @param {{ expectedStatus?: "idle" | "working"; draft?: string; dismissEsc?: number }} [cfg]
         * @returns {ScenarioSpec}
         */
        const codexLiveScenario = (scenario, description, commandText, offsetMs, cfg = {}) => ({
          agent: "codex",
          scenario,
          description,
          expectedStatus: cfg.expectedStatus ?? "idle",
          expectedDialog: false,
          captureMode: "prompts",
          captureAnsi: true,
          isolatedConfig: true,
          backend: "tmux",
          auth: "chatgpt",
          captureOffsetMs: offsetMs,
          gitInit: true,
          input: cfg.draft ? `${cfg.draft} (typed mid-turn without Enter)` : `${commandText} + Enter`,
          argv: ["codex", "--no-daemon", "-m", "gpt-6-luna", "--ask-for-approval", "on-request", "--sandbox", "read-only"],
          extraEnv: ({ configDir }) => ({ CODEX_HOME: configDir }),
          secrets: authSeed.secrets,
          setup: async ({ cwd, configDir }) => {
            await authSeed.setup({ configDir });
            await seedDummyWorkspace(cwd);
            await fsp.writeFile(
              path.join(configDir, "config.toml"),
              `check_for_update_on_startup = false\n\n[projects.${JSON.stringify(cwd)}]\ntrust_level = "trusted"\n`,
            );
          },
          teardown: authSeed.teardown,
          interact: async ({ sendText, sendKeys, sleep, waitFor, capture }) => {
            if ((await waitFor(/^›\s/m, 20_000)) === null) return null;
            await sendText(commandText);
            await sleep(250);
            await sendKeys(["Enter"]);
            await sleep(offsetMs);
            if (cfg.draft) {
              await sendText(cfg.draft);
              await sleep(300);
            }
            const screen = await capture();
            for (let i = 0; i < (cfg.dismissEsc ?? 0); i++) {
              await sendKeys(["Escape"]);
              await sleep(250);
            }
            return screen;
          },
        });
        const codexWorkingPrompt = "List the files in this directory with a shell command, then count from 1 to 40, one number per line.";
        specs.push(
          codexLiveScenario("working", "Mid-turn working screen at ~2s in tmux (ANSI)", codexWorkingPrompt, 2000, {
            expectedStatus: "working",
            dismissEsc: 1,
          }),
          codexLiveScenario("working-draft", "Mid-turn working screen with unsent draft in tmux (ANSI)", codexWorkingPrompt, 5000, {
            expectedStatus: "working",
            draft: "follow-up note",
            dismissEsc: 1,
          }),
          codexLiveScenario("slash-diff-1.5s", "Codex /diff opens split Diff sidebar panel", "/diff", 1500, { dismissEsc: 1 }),
          codexLiveScenario("slash-status-1.5s", "Codex /status opens tabbed Session status panel", "/status", 1500, { dismissEsc: 1 }),
          codexLiveScenario("slash-mcp-1.5s", "Codex /mcp prints MCP Tools inline", "/mcp", 1500),
          codexLiveScenario("slash-ps-1.5s", "Codex /ps prints Background terminals inline", "/ps", 1500),
          codexLiveScenario("slash-plan-1.5s", "Codex /plan (no args) toggles Plan mode locally", "/plan", 1500),
          codexLiveScenario("slash-new-1.5s", "Codex /new in a Git repo opens worktree picker panel", "/new", 1500, { dismissEsc: 1 }),
          codexLiveScenario("slash-help-1.5s", "Codex /help prints Unrecognized command inline", "/help", 1500),
          codexLiveScenario("slash-btw-1.5s", "Codex /btw opens side-chat sidebar (2 Esc)", "/btw", 1500, { dismissEsc: 2 }),
          codexLiveScenario("slash-model-gpt-6-luna-1.5s", "Codex /model <arg> switches model locally", "/model gpt-6-luna", 1500),
        );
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
        expectedDialogKind: "workspace_trust",
        expectedDialogInitialHighlight: "allow",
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
        const hostPiAuthPath = path.join(os.homedir(), ".pi", "agent", "auth.json");
        /**
         * Opt-in live Pi working / slash-command capture in an isolated `--agent-dir` seeded with host `auth.json`.
         * @param {string} scenario
         * @param {string} description
         * @param {string} commandText
         * @param {number} offsetMs
         * @param {{ expectedStatus?: "idle" | "working"; draft?: string; dismissEsc?: number }} [cfg]
         * @returns {ScenarioSpec}
         */
        const piLiveScenario = (scenario, description, commandText, offsetMs, cfg = {}) => ({
          agent: "pi",
          scenario,
          description,
          expectedStatus: cfg.expectedStatus ?? "idle",
          expectedDialog: false,
          captureMode: "prompts",
          captureAnsi: true,
          isolatedConfig: true,
          backend: "tmux",
          auth: "google-ai-ultra",
          captureOffsetMs: offsetMs,
          gitInit: true,
          input: cfg.draft ? `${cfg.draft} (typed mid-turn without Enter)` : `${commandText} + Enter`,
          argv: [
            "pi",
            "--model",
            "google-ai-ultra/gemini-3.5-flash-lite",
            "--no-extensions",
            "--no-skills",
            "--no-prompt-templates",
            "--no-themes",
            "--no-mcp",
            "--no-context-files",
            "--agent-dir",
            "__CONFIG_DIR__",
          ],
          secrets: () => {
            try {
              return collectCredentialStrings(JSON.parse(fs.readFileSync(hostPiAuthPath, "utf8")));
            } catch {
              return [];
            }
          },
          setup: async ({ cwd, configDir }) => {
            await seedDummyWorkspace(cwd);
            if (!fs.existsSync(hostPiAuthPath)) throw new Error("no Pi auth.json found");
            await fsp.writeFile(path.join(configDir, "auth.json"), await fsp.readFile(hostPiAuthPath, "utf8"), { mode: 0o600 });
            await fsp.writeFile(path.join(configDir, "settings.json"), JSON.stringify({ quietStartup: true, radiusIntroShown: true }));
          },
          interact: async ({ sendText, sendKeys, sleep, waitStable, capture }) => {
            await waitStable(3500);
            await sendText(commandText);
            await sleep(150);
            await sendKeys(["Enter"]);
            await sleep(offsetMs);
            if (cfg.draft) {
              await sendText(cfg.draft);
              await sleep(300);
            }
            const screen = await capture();
            for (let i = 0; i < (cfg.dismissEsc ?? 0); i++) {
              await sendKeys(["Escape"]);
              await sleep(250);
            }
            return screen;
          },
        });
        const piWorkingPrompt = "List the files in this directory with a shell command, then count from 1 to 40, one number per line.";
        specs.push(
          piLiveScenario("working", "Opt-in LLM-backed Pi working spinner screen at ~2s (ANSI)", piWorkingPrompt, 2000, {
            expectedStatus: "working",
            dismissEsc: 1,
          }),
          piLiveScenario("working-draft", "Opt-in LLM-backed Pi working screen with unsent draft (ANSI)", piWorkingPrompt, 2000, {
            expectedStatus: "working",
            draft: "follow-up note",
            dismissEsc: 1,
          }),
          piLiveScenario("slash-session-1.5s", "Pi /session prints Session Info inline", "/session", 1500),
          piLiveScenario("slash-clear-1.5s", "Pi /clear becomes a live LLM turn", "/clear", 1500, { expectedStatus: "working", dismissEsc: 1 }),
          piLiveScenario("slash-help-1.5s", "Pi /help becomes a live LLM turn", "/help", 1500, { expectedStatus: "working", dismissEsc: 1 }),
          piLiveScenario("slash-resume-arg-1.5s", "Pi /resume <arg> becomes a live LLM turn", "/resume nonexistent-session-id", 1500, {
            expectedStatus: "working",
            dismissEsc: 1,
          }),
          piLiveScenario("slash-model-1.5s", "Pi /model opens selector panel", "/model", 1500, { dismissEsc: 1 }),
          piLiveScenario("slash-model-arg-1.5s", "Pi /model <arg> 1-Enter accepts autocomplete popup", "/model google-ai-ultra/gemini-4-carbon", 1500, {
            dismissEsc: 1,
          }),
          piLiveScenario("slash-thinking-1.5s", "Pi /thinking opens Thinking Level picker", "/thinking", 1500, { dismissEsc: 1 }),
        );
      }
    } else if (agent === "agy") {
      specs.push({
        agent: "agy",
        scenario: "trust-prompt",
        description: "Workspace trust confirmation dialog on startup in an untrusted folder (never confirmed; host config untouched)",
        expectedStatus: "blocked",
        expectedDialog: true,
        expectedDialogKind: "workspace_trust",
        expectedDialogInitialHighlight: "allow",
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

      /**
       * Poll the pane until `predicate(plain)` matches, then pause briefly and return the ANSI frame.
       * @param {() => Promise<string>} capture
       * @param {(plain: string) => boolean} predicate
       * @param {number} [timeoutMs]
       * @returns {Promise<string | null>}
       */
      const waitForAgyPlain = async (capture, predicate, timeoutMs = 5000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const raw = await capture();
          if (predicate(stripAnsiEscapes(raw))) {
            await new Promise((r) => setTimeout(r, 300));
            return capture();
          }
          await new Promise((r) => setTimeout(r, 200));
        }
        return null;
      };

      /**
       * Safe interactive `agy` ANSI scenario (never submits Enter / never sends paid LLM prompts; trusts the
       * temp cwd only for this process via session-only `--settings`, leaving host `settings.json` untouched).
       * @param {string} scenario
       * @param {string} description
       * @param {{
       *   expectedInputBox: ExpectedInputBoxSpec;
       *   expectedVerifyPasted?: ExpectedVerifyPastedSpec;
       *   cols?: number;
       *   rows?: number;
       *   setup?: ScenarioSpec["setup"];
       *   interact: NonNullable<ScenarioSpec["interact"]>;
       * }} config
       * @returns {ScenarioSpec}
       */
      const agyAnsiScenario = (scenario, description, config) => ({
        agent: "agy",
        scenario,
        description,
        expectedStatus: "idle",
        expectedDialog: false,
        expectedInputBox: config.expectedInputBox,
        ...(config.expectedVerifyPasted ? { expectedVerifyPasted: config.expectedVerifyPasted } : {}),
        ...(config.cols ? { cols: config.cols } : {}),
        ...(config.rows ? { rows: config.rows } : {}),
        captureMode: "safe",
        captureAnsi: true,
        isolatedConfig: false,
        argv: ["agy", "--settings", '{"trustedWorkspaces":["__CWD__"]}'],
        ...(config.setup ? { setup: config.setup } : {}),
        interact: config.interact,
      });

      /**
       * Idle footer under one permission-mode launch flag, as Mux reads it (`capture-pane -p`, never typed into).
       * @param {string} scenario
       * @param {string} description
       * @param {string[]} flags
       * @param {RegExp} ready
       * @param {number} [cols]
       * @returns {ScenarioSpec}
       */
      const agyModeScenario = (scenario, description, flags, ready, cols) => ({
        agent: "agy",
        scenario,
        description,
        expectedStatus: "idle",
        expectedDialog: false,
        ...(cols ? { cols } : {}),
        captureMode: "safe",
        isolatedConfig: false,
        argv: ["agy", "--settings", '{"trustedWorkspaces":["__CWD__"]}', ...flags],
        interact: async ({ sendKeys, capture }) => waitForAgyIdle({ sendKeys, capture, ready }),
      });
      specs.push(
        agyModeScenario("mode-idle-plan", "Idle footer under --mode plan", ["--mode", "plan"], agyFooterRe("plan")),
        agyModeScenario(
          "mode-idle-accept-edits",
          "Idle footer under --mode accept-edits",
          ["--mode", "accept-edits"],
          agyFooterRe("accept-edits"),
        ),
        agyModeScenario(
          "mode-idle-skip-permissions",
          "Idle footer under --dangerously-skip-permissions: the model without a mode label",
          ["--dangerously-skip-permissions"],
          AGY_UNLABELLED_FOOTER_RE,
        ),
        agyModeScenario(
          "mode-idle-plan-skip-permissions",
          "Idle footer under --mode plan --dangerously-skip-permissions: labelled plan although approvals are skipped",
          ["--mode", "plan", "--dangerously-skip-permissions"],
          agyFooterRe("plan"),
        ),
        agyModeScenario(
          "mode-idle-accept-edits-narrow50",
          "Idle accept-edits footer at 50 columns: the whole right part is left out",
          ["--mode", "accept-edits"],
          /Accept-edits mode:[\s\S]*\n\? for shortcuts[ \t]*$/m,
          50,
        ),
      );

      specs.push(
        agyAnsiScenario(
          "idle-ansi",
          "Settled idle composer in Auto mode showing the real SGR 90 gray mode placeholder (capture-pane -e; session-only --settings)",
          {
            expectedInputBox: { kind: "empty", alsoCheckStripped: true },
            interact: async ({ sendKeys, capture }) => waitForAgyIdle({ sendKeys, capture }),
          },
        ),
        agyAnsiScenario(
          "idle-empty-ansi",
          "Settled idle composer with empty prompt (no placeholder) after typing and backspacing (capture-pane -e; session-only --settings)",
          {
            expectedInputBox: { kind: "empty", alsoCheckStripped: true },
            interact: async ({ sendText, sendKeys, capture }) => {
              if ((await waitForAgyIdle({ sendKeys, capture })) === null) return null;
              await sendText("a");
              await new Promise((r) => setTimeout(r, 300));
              await sendKeys(["BSpace"]);
              return waitForAgyPlain(capture, (plain) => /^>\s*$/m.test(plain));
            },
          },
        ),
        agyAnsiScenario(
          "draft-ansi",
          "Single-line user draft text in default foreground color (capture-pane -e; never submitted)",
          {
            expectedInputBox: { kind: "draft", text: "explain how reconnect backoff works" },
            expectedVerifyPasted: { text: "explain how reconnect backoff works", ok: true, stripAnsi: false },
            interact: async ({ sendText, sendKeys, capture }) => {
              if ((await waitForAgyIdle({ sendKeys, capture })) === null) return null;
              await sendText("explain how reconnect backoff works");
              return waitForAgyPlain(capture, (plain) => plain.includes("> explain how reconnect backoff works"));
            },
          },
        ),
        agyAnsiScenario(
          "mention-popup-ansi",
          "Open @ file/context mention completion popup below the composer with workspace file candidates (capture-pane -e; never submitted)",
          {
            expectedInputBox: { kind: "completion_menu", menuKind: "mention", text: "inspect @" },
            expectedVerifyPasted: { text: "inspect @", ok: false, reason: "completion_menu", stripAnsi: false },
            setup: async ({ cwd }) => {
              await fsp.writeFile(path.join(cwd, "README.md"), "# Demo\n");
              await fsp.writeFile(path.join(cwd, "package.json"), '{"name":"demo"}\n');
              await fsp.mkdir(path.join(cwd, "src"), { recursive: true });
              await fsp.writeFile(path.join(cwd, "src", "index.ts"), "export const x = 1;\n");
            },
            interact: async ({ sendText, sendKeys, capture }) => {
              if ((await waitForAgyIdle({ sendKeys, capture })) === null) return null;
              await sendText("inspect @");
              return waitForAgyPlain(
                capture,
                (plain) => plain.includes("README.md") && plain.includes("↑/↓ Navigate"),
              );
            },
          },
        ),
        agyAnsiScenario(
          "slash-popup-ansi",
          "Open / slash command completion popup for partial prefix `/co` highlighting `/config` (capture-pane -e; never submitted)",
          {
            expectedInputBox: {
              kind: "completion_menu",
              menuKind: "slash",
              text: "/co",
              highlightedSlashIncludes: "/config",
            },
            expectedVerifyPasted: { text: "/co", ok: false, reason: "completion_menu", stripAnsi: false },
            interact: async ({ sendText, sendKeys, capture }) => {
              if ((await waitForAgyIdle({ sendKeys, capture })) === null) return null;
              await sendText("/co");
              return waitForAgyPlain(
                capture,
                (plain) => plain.includes("> /config") && plain.includes("↑/↓ Navigate"),
              );
            },
          },
        ),
        agyAnsiScenario(
          "slash-bare-ansi",
          "Exact bare slash command `/compact` with the completion popup highlighting `/compact` (capture-pane -e; never submitted)",
          {
            expectedInputBox: {
              kind: "completion_menu",
              menuKind: "slash",
              text: "/compact",
              highlightedSlashIncludes: "/compact",
            },
            expectedVerifyPasted: { text: "/compact", ok: true, stripAnsi: false },
            interact: async ({ sendText, sendKeys, capture }) => {
              if ((await waitForAgyIdle({ sendKeys, capture })) === null) return null;
              await sendText("/compact");
              return waitForAgyPlain(
                capture,
                (plain) => plain.includes("> /compact  ") && plain.includes("↑/↓ Navigate"),
              );
            },
          },
        ),
        agyAnsiScenario(
          "slash-cmd-args-ansi",
          "Slash command with free-form arguments (`/compact keep summary`): completion popup and hint row dismiss cleanly (capture-pane -e; never submitted)",
          {
            expectedInputBox: { kind: "draft", text: "/compact keep summary" },
            expectedVerifyPasted: { text: "/compact keep summary", ok: true, stripAnsi: false },
            interact: async ({ sendText, sendKeys, capture }) => {
              if ((await waitForAgyIdle({ sendKeys, capture })) === null) return null;
              await sendText("/compact keep summary");
              return waitForAgyPlain(
                capture,
                (plain) => plain.includes("> /compact keep summary") && !plain.includes("↑/↓ Navigate"),
              );
            },
          },
        ),
        agyAnsiScenario(
          "slash-cmd-args-popup-ansi",
          "Slash command with argument completion (`/model gemini`): live argument picker and hint row remain open (capture-pane -e; never submitted)",
          {
            expectedInputBox: { kind: "completion_menu", menuKind: "slash", text: "/model gemini" },
            expectedVerifyPasted: { text: "/model gemini", ok: false, reason: "completion_menu", stripAnsi: false },
            interact: async ({ sendText, sendKeys, capture }) => {
              if ((await waitForAgyIdle({ sendKeys, capture })) === null) return null;
              await sendText("/model gemini");
              return waitForAgyPlain(
                capture,
                (plain) => plain.includes("> /model gemini") && plain.includes("↑/↓ Navigate"),
              );
            },
          },
        ),
        agyAnsiScenario(
          "slash-cmd-args-exact-ansi",
          "Slash command with exact argument match (`/model gemini-4-neon-high`): argument picker highlights exact `gemini-4-neon-high` candidate (capture-pane -e; never submitted)",
          {
            expectedInputBox: { kind: "completion_menu", menuKind: "slash", text: "/model gemini-4-neon-high" },
            expectedVerifyPasted: { text: "/model gemini-4-neon-high", ok: true, stripAnsi: false },
            interact: async ({ sendText, sendKeys, capture }) => {
              if ((await waitForAgyIdle({ sendKeys, capture })) === null) return null;
              await sendText("/model gemini-4-neon-high");
              return waitForAgyPlain(
                capture,
                (plain) =>
                  plain.includes("> /model gemini-4-neon-high") &&
                  /^>\s+.*\bgemini-4-neon-high\b/m.test(plain) &&
                  plain.includes("↑/↓ Navigate"),
              );
            },
          },
        ),
        agyAnsiScenario(
          "slash-cmd-args-ambiguous-ansi",
          "Slash command with ambiguous argument prefix (`/model gemini-4-carbon`): argument picker highlights `gemini-4-carbon-medium` so Enter stays withheld (capture-pane -e; never submitted)",
          {
            expectedInputBox: { kind: "completion_menu", menuKind: "slash", text: "/model gemini-4-carbon" },
            expectedVerifyPasted: { text: "/model gemini-4-carbon", ok: false, reason: "completion_menu", stripAnsi: false },
            interact: async ({ sendText, sendKeys, capture }) => {
              if ((await waitForAgyIdle({ sendKeys, capture })) === null) return null;
              await sendText("/model gemini-4-carbon");
              return waitForAgyPlain(
                capture,
                (plain) =>
                  plain.includes("> /model gemini-4-carbon") &&
                  plain.includes("gemini-4-carbon-medium") &&
                  plain.includes("↑/↓ Navigate"),
              );
            },
          },
        ),
        agyAnsiScenario(
          "slash-no-matches-ansi",
          "Unknown slash command (`/zzqnotacommand`) showing an empty `No matches` popup and navigation hint (capture-pane -e; never submitted)",
          {
            expectedInputBox: { kind: "draft", text: "/zzqnotacommand" },
            expectedVerifyPasted: { text: "/zzqnotacommand", ok: true, stripAnsi: false },
            interact: async ({ sendText, sendKeys, capture }) => {
              if ((await waitForAgyIdle({ sendKeys, capture })) === null) return null;
              await sendText("/zzqnotacommand");
              return waitForAgyPlain(
                capture,
                (plain) =>
                  plain.includes("> /zzqnotacommand") &&
                  plain.includes("No matches") &&
                  plain.includes("↑/↓ Navigate"),
              );
            },
          },
        ),
        agyAnsiScenario(
          "slash-cmd-args-no-matches-ansi",
          "Slash command with an unmatched argument (`/model zzqnotamodel`) showing an empty `No matches` popup and navigation hint (capture-pane -e; never submitted)",
          {
            expectedInputBox: { kind: "draft", text: "/model zzqnotamodel" },
            expectedVerifyPasted: { text: "/model zzqnotamodel", ok: true, stripAnsi: false },
            interact: async ({ sendText, sendKeys, capture }) => {
              if ((await waitForAgyIdle({ sendKeys, capture })) === null) return null;
              await sendText("/model zzqnotamodel");
              return waitForAgyPlain(
                capture,
                (plain) =>
                  plain.includes("> /model zzqnotamodel") &&
                  plain.includes("No matches") &&
                  plain.includes("↑/↓ Navigate"),
              );
            },
          },
        ),
        agyAnsiScenario(
          "bash-mode-ansi",
          "Shell/bash mode activated by leading `!` (`! git status`) with bold-blue `!` prompt glyph and bash-mode footer (capture-pane -e; never submitted)",
          {
            expectedInputBox: { kind: "bash_mode", text: "git status" },
            expectedVerifyPasted: { text: "git status", ok: false, reason: "bash_mode", stripAnsi: false },
            interact: async ({ sendText, sendKeys, capture }) => {
              if ((await waitForAgyIdle({ sendKeys, capture })) === null) return null;
              await sendText("!git status");
              return waitForAgyPlain(
                capture,
                (plain) => plain.includes("! git status") && plain.includes("activated bash mode"),
              );
            },
          },
        ),
        agyAnsiScenario(
          "scrolled-inline-ansi",
          "Long single-line ASCII prompt (~843 chars) scrolling inline in 80x24 Antigravity (`> ↑ N more lines`, capture-pane -e; never submitted)",
          {
            cols: 80,
            rows: 24,
            expectedInputBox: { kind: "draft" },
            expectedVerifyPasted: {
              text: SCROLLED_CODEX_AGY_TEXT,
              ok: true,
              stripAnsi: true,
              preBoxText: "",
            },
            interact: async ({ pasteText, sendKeys, capture }) => {
              if ((await waitForAgyIdle({ sendKeys, capture })) === null) return null;
              await pasteText(SCROLLED_CODEX_AGY_TEXT, true);
              return waitForAgyPlain(
                capture,
                (plain) => /↑\s*\d+\s+more\s+lines/i.test(plain) && plain.includes("_END_ASCII"),
              );
            },
          },
        ),
        agyAnsiScenario(
          "paste-badge-ansi",
          "24 KiB single-line UTF-8 bracketed paste collapsed to `[Pasted text #1 8111 chars]` in 80x24 Antigravity (capture-pane -e; never submitted)",
          {
            cols: 80,
            rows: 24,
            expectedInputBox: { kind: "draft", textPattern: "^\\[Pasted text #\\d+ \\d+ chars?\\]$" },
            expectedVerifyPasted: {
              text: LONG_SINGLE_LINE_UTF8_TEXT,
              ok: true,
              stripAnsi: true,
            },
            interact: async ({ pasteText, sendKeys, capture }) => {
              if ((await waitForAgyIdle({ sendKeys, capture })) === null) return null;
              await pasteText(LONG_SINGLE_LINE_UTF8_TEXT, true);
              return waitForAgyPlain(capture, (plain) => /\[Pasted text #\d+ 8111 chars?\]/.test(plain));
            },
          },
        ),
      );
      if (includePrompts) {
        specs.push({
          agent: "agy",
          scenario: "approval-command",
          description:
            "Opt-in LLM-backed shell command approval dialog in accept-edits mode (session-only --settings workspace trust; host settings.json untouched; dismissed with Esc)",
          expectedStatus: "blocked",
          expectedDialog: true,
          expectedDialogKind: "tool_approval",
          expectedDialogInitialHighlight: "allow",
          captureMode: "prompts",
          isolatedConfig: false,
          auth: "google_oauth",
          argv: [
            "agy",
            "--model",
            "gemini-4-carbon-low",
            "--mode",
            "accept-edits",
            "--settings",
            '{"trustedWorkspaces":["__CWD__"]}',
          ],
          interact: async ({ sendText, sendKeys, sleep, capture }) => {
            if ((await waitForAgyIdle({ sendKeys, capture })) === null) return null;
            await sendText("Use the shell tool to run exactly this command and nothing else: touch PASEO_TUI_FIXTURE.txt");
            await sleep(200);
            await sendKeys(["Enter"]);
            const screen = await waitForDialog(capture, /requesting permission|tab amend|esc skip|yes, run command/i, 90_000);
            if (screen !== null) await sendKeys(["Escape"]);
            return screen;
          },
        });
        /**
         * Opt-in live `agy` working / slash-command capture using session-only `--settings` workspace trust.
         * @param {string} scenario
         * @param {string} description
         * @param {string} commandText
         * @param {number} offsetMs
         * @param {{ expectedStatus?: "idle" | "working"; draft?: string; dismissEsc?: number }} [cfg]
         * @returns {ScenarioSpec}
         */
        const agyLiveScenario = (scenario, description, commandText, offsetMs, cfg = {}) => ({
          agent: "agy",
          scenario,
          description,
          expectedStatus: cfg.expectedStatus ?? "idle",
          expectedDialog: false,
          captureMode: "prompts",
          captureAnsi: true,
          isolatedConfig: false,
          backend: "tmux",
          auth: "google_oauth",
          captureOffsetMs: offsetMs,
          gitInit: true,
          input: cfg.draft ? `${cfg.draft} (typed mid-turn without Enter)` : `${commandText} + Enter`,
          argv: ["agy", "--settings", '{"trustedWorkspaces":["__CWD__"]}'],
          setup: async ({ cwd }) => {
            await seedDummyWorkspace(cwd);
          },
          interact: async ({ sendText, sendKeys, sleep, capture }) => {
            if ((await waitForAgyIdle({ sendKeys, capture })) === null) return null;
            await sendText(commandText);
            await sleep(150);
            await sendKeys(["Enter"]);
            await sleep(offsetMs);
            if (cfg.draft) {
              await sendText(cfg.draft);
              await sleep(300);
            }
            const screen = await capture();
            for (let i = 0; i < (cfg.dismissEsc ?? 0); i++) {
              await sendKeys(["Escape"]);
              await sleep(250);
            }
            return screen;
          },
        });
        const agyWorkingPrompt = "List the files in this directory with a shell command, then count from 1 to 40, one number per line.";
        specs.push(
          agyLiveScenario("working", "Mid-turn working screen at ~2s in tmux (ANSI)", agyWorkingPrompt, 2000, {
            expectedStatus: "working",
            dismissEsc: 1,
          }),
          agyLiveScenario("working-draft", "Mid-turn working screen with unsent draft in tmux (ANSI)", agyWorkingPrompt, 5000, {
            expectedStatus: "working",
            draft: "follow-up note",
            dismissEsc: 1,
          }),
          agyLiveScenario("slash-effort-1.5s", "Agy /effort (no args) opens Set Effort panel", "/effort", 1500, { dismissEsc: 1 }),
          agyLiveScenario("slash-swarm-board-1.5s", "Agy /swarm board prints inline notice when no swarm is active", "/swarm board", 1500),
          agyLiveScenario("slash-usage-1.5s", "Agy /usage opens Models & Quota panel", "/usage", 1500, { dismissEsc: 1 }),
          agyLiveScenario("slash-status-1.5s", "Agy /status autocompletes /statusline on 1 Enter", "/status", 1500),
          agyLiveScenario("slash-model-1.5s", "Agy /model (no args) opens model+effort picker", "/model", 1500, { dismissEsc: 1 }),
          agyLiveScenario("slash-model-gemini-4-neon-high-1.5s", "Agy /model <arg> switches model locally on 1 Enter", "/model gemini-4-neon-high", 1500),
          agyLiveScenario("slash-keybindings-1.5s", "Agy /keybindings spawns external vi", "/keybindings", 1500),
        );

        /**
         * Opt-in live `agy` interactive question scenario using session-only `--settings` workspace trust.
         * Scenarios sharing `sessionGroup` reuse one isolated tmux session and one LLM prompt when captured together,
         * and always dismiss the dialog with `Esc` before closing the session.
         * @param {string} scenario
         * @param {string} description
         * @param {{
         *   sessionGroup: string;
         *   prompt: string;
         *   waitPattern: RegExp;
         *   cols?: number;
         *   rows?: number;
         *   finishEscCount?: number;
         *   captureStep: (ctx: InteractContext) => Promise<string | null>;
         * }} cfg
         * @returns {ScenarioSpec}
         */
        const agyQuestionScenario = (scenario, description, cfg) => ({
          agent: "agy",
          scenario,
          description,
          expectedStatus: "blocked",
          expectedDialog: false,
          captureMode: "prompts",
          isolatedConfig: false,
          auth: "google_oauth",
          ...(cfg.cols ? { cols: cfg.cols } : {}),
          ...(cfg.rows ? { rows: cfg.rows } : {}),
          argv: [
            "agy",
            "--model",
            "gemini-4-carbon-low",
            "--settings",
            '{"trustedWorkspaces":["__CWD__"]}',
          ],
          sessionGroup: cfg.sessionGroup,
          prepareSession: async ({ sendText, sendKeys, sleep, capture }) => {
            if ((await waitForAgyIdle({ sendKeys, capture })) === null) return false;
            await sendText(cfg.prompt);
            await sleep(200);
            await sendKeys(["Enter"]);
            const opened = await waitForDialog(
              capture,
              new RegExp(cfg.waitPattern.source, cfg.waitPattern.flags),
              90_000,
            );
            return opened !== null;
          },
          finishSession: async ({ sendKeys, sleep }) => {
            const count = cfg.finishEscCount ?? 1;
            for (let i = 0; i < count; i++) {
              await sendKeys(["Escape"]);
              await sleep(400);
            }
          },
          interact: cfg.captureStep,
        });

        const agySingleQuestionPrompt =
          'Use your interactive question tool to ask me 1 single-select question before doing anything else. Question: "Which database should we use for local storage?" Options: "SQLite" (Lightweight embedded single-file database), "PostgreSQL" (Full-featured relational database server), "DuckDB" (In-process analytical SQL database). Do not answer it yourself.';
        const agySingleQuestionWait =
          /^Question\n─{20,}[\s\S]*Question\s+1\/1:[\s\S]*Which database should we use[\s\S]*SQLite[\s\S]*Write-in[\s\S]*esc\s+Skip/m;

        const agySingleYesQuestionPrompt =
          'Use your interactive question tool to ask me 1 single-select question before doing anything else. Question: "Do you want to enable verbose logging?" Options: "Yes, enable verbose logging" (Print detailed diagnostic events), "No, keep default logging" (Only print standard messages), "Only for errors" (Log extra context on failures). Do not answer it yourself.';
        const agySingleYesQuestionWait =
          /^Question\n─{20,}[\s\S]*Question\s+1\/1:[\s\S]*Do you want to enable verbose logging\?[\s\S]*Yes,\s*enable verbose logging[\s\S]*esc\s+Skip/m;

        const agyMultiSelectPrompt =
          'Use your interactive question tool to ask me 1 multi-select (checkbox, allow selecting multiple options) question before doing anything else. Question: "Which features should we enable?" Options: "Logging" (Structured JSON log output), "Metrics" (Prometheus counters and histograms), "Tracing" (OpenTelemetry span export). Do not answer it yourself.';
        const agyMultiSelectWait =
          /^Question\n─{20,}[\s\S]*Question\s+1\/1:[\s\S]*Which features should we enable\?[\s\S]*Logging[\s\S]*Metrics[\s\S]*esc\s+Skip/m;

        const agyMultiQuestionPrompt =
          'Use your interactive question tool to ask me 2 separate questions in a single interactive question tool call before doing anything else. Question 1 (single-select): "Which database should we use?" with options "SQLite" (Embedded single-file DB) and "PostgreSQL" (Client-server relational DB). Question 2 (single-select): "Which test runner should we configure?" with options "Vitest" (Fast Vite-native test runner) and "Node test" (Built-in node:test runner). Do not answer them yourself.';
        const agyMultiQuestionWait =
          /^Question\n─{20,}[\s\S]*Question\s+1\/[2-9]:[\s\S]*Which database should we use\?[\s\S]*SQLite[\s\S]*esc\s+Skip/m;

        specs.push(
          agyQuestionScenario(
            "question-single-select",
            "Opt-in LLM-backed single-select interactive question dialog (Question 1/1, initial cursor on option 1; session-only --settings workspace trust; dismissed with Esc)",
            {
              sessionGroup: "agy-question-single",
              prompt: agySingleQuestionPrompt,
              waitPattern: agySingleQuestionWait,
              captureStep: async ({ capture }) => capture(),
            },
          ),
          agyQuestionScenario(
            "question-write-in-cursor",
            "Opt-in LLM-backed single-select interactive question dialog with cursor navigated onto `Write-in...` (reuses single-select question; dismissed with Esc)",
            {
              sessionGroup: "agy-question-single",
              prompt: agySingleQuestionPrompt,
              waitPattern: agySingleQuestionWait,
              captureStep: async ({ sendKeys, sleep, capture }) => {
                for (let i = 0; i < 6; i++) {
                  const cur = stripAnsiEscapes(await capture());
                  if (/^>\s*\d+\.\s*Write-in/m.test(cur)) {
                    await sleep(400);
                    return capture();
                  }
                  await sendKeys(["Down"]);
                  await sleep(350);
                }
                const last = stripAnsiEscapes(await capture());
                return /^>\s*\d+\.\s*Write-in/m.test(last) ? capture() : null;
              },
            },
          ),
          agyQuestionScenario(
            "question-narrow",
            "Opt-in LLM-backed single-select interactive question dialog in a narrow 60x24 terminal (reuses single-select question; dismissed with Esc)",
            {
              sessionGroup: "agy-question-single",
              prompt: agySingleQuestionPrompt,
              waitPattern: agySingleQuestionWait,
              cols: 60,
              rows: 24,
              captureStep: async ({ sendKeys, resizeWindow, sleep, capture }) => {
                for (let i = 0; i < 6; i++) {
                  if (/^>\s*1\./m.test(stripAnsiEscapes(await capture()))) break;
                  await sendKeys(["Up"]);
                  await sleep(300);
                }
                await resizeWindow(60, 24);
                await sleep(800);
                const screen = await capture();
                return /SQLite/i.test(stripAnsiEscapes(screen)) ? screen : null;
              },
            },
          ),
          agyQuestionScenario(
            "question-single-select-yes",
            "Opt-in LLM-backed single-select interactive question titled `Do you want to ...?` with cursor on `Yes, ...` (regression screen for tool-approval misclassification; dismissed with Esc)",
            {
              sessionGroup: "agy-question-single-yes",
              prompt: agySingleYesQuestionPrompt,
              waitPattern: agySingleYesQuestionWait,
              captureStep: async ({ capture }) => capture(),
            },
          ),
          agyQuestionScenario(
            "question-multi-select",
            "Opt-in LLM-backed multi-select interactive question dialog with nothing ticked (session-only --settings workspace trust; dismissed with Esc)",
            {
              sessionGroup: "agy-question-multi-select",
              prompt: agyMultiSelectPrompt,
              waitPattern: agyMultiSelectWait,
              captureStep: async ({ capture }) => capture(),
            },
          ),
          agyQuestionScenario(
            "question-multi-select-ticked",
            "Opt-in LLM-backed multi-select interactive question dialog with option 1 ticked via Space (reuses multi-select question; dismissed with Esc)",
            {
              sessionGroup: "agy-question-multi-select",
              prompt: agyMultiSelectPrompt,
              waitPattern: agyMultiSelectWait,
              captureStep: async ({ sendKeys, sleep, capture }) => {
                const before = await capture();
                const plainBefore = stripAnsiEscapes(before);
                const toggleKey = /enter\s+toggle/i.test(plainBefore) && !/space\s+toggle/i.test(plainBefore) ? "Enter" : "Space";
                await sendKeys([toggleKey]);
                await sleep(700);
                const after = await capture();
                return after !== before ? after : null;
              },
            },
          ),
          agyQuestionScenario(
            "question-multi-question",
            "Opt-in LLM-backed multi-question interactive question dialog (`Question 1/2:`; session-only --settings workspace trust; dismissed with Esc)",
            {
              sessionGroup: "agy-question-multi-question",
              prompt: agyMultiQuestionPrompt,
              waitPattern: agyMultiQuestionWait,
              captureStep: async ({ capture }) => capture(),
            },
          ),
        );
      }
    }
  }

  for (const agent of agents) {
    if (agent === "claude" || agent === "codex") specs.push(...panelTurnScenarios(agent));
  }
  return specs;
}

/** Three short headers: their tab list does not fit on one row of a phone-size pane. */
const NARROW_MULTI_QUESTION_INPUT = {
  questions: [
    {
      question: "Which database should we use?",
      header: "Database",
      options: [
        { label: "SQLite", description: "Embedded single-file DB" },
        { label: "PostgreSQL", description: "Client-server relational DB" },
      ],
      multiSelect: false,
    },
    {
      question: "Which test runner should we configure?",
      header: "Test runner",
      options: [
        { label: "Vitest", description: "Fast Vite-native test runner" },
        { label: "Node test", description: "Built-in node:test runner" },
      ],
      multiSelect: false,
    },
    {
      question: "Where should we deploy it?",
      header: "Deployment",
      options: [
        { label: "Managed container service", description: "No servers to look after" },
        { label: "Own server", description: "One small machine" },
      ],
      multiSelect: false,
    },
  ],
};

/**
 * Build the deterministic list of interactive frame-sequence capture specs for the requested agents.
 * Each sequence captures an initial settled screen, sends canonical plugin key sequences (mapped via
 * `mapPluginKeyToTmux` just like `server/tmux/pane-io.ts`), and captures each subsequent settled screen.
 *
 * Safe mode spends ZERO LLM tokens and never mutates host CLI settings:
 * - `claude`, `codex`, `pi` run in fully isolated config dirs with placeholder API keys so both Allow and Deny
 *   workspace-trust transitions are captured end-to-end.
 * - `agy` stops at `Select login method` when `HOME` is isolated and persists `trustedWorkspaces` into host
 *   `~/.gemini/antigravity-cli/settings.json` if Allow is confirmed, so safe mode captures `trust-prompt-nav-deny`
 *   (Down -> Up -> Esc) without mutating host settings.
 *
 * @param {readonly AgentId[]} agents
 * @param {boolean} [includePrompts]
 * @returns {SequenceSpec[]}
 */
export function buildSequenceSpecs(agents, includePrompts = false) {
  const placeholderAnthropicKey = "sk-ant-api03-fixture-placeholder-00000000000000000000";
  const placeholderOpenAiKey = "sk-fixture-placeholder-not-real-00000000000000000000";
  /** @type {SequenceSpec[]} */
  const specs = [];

  for (const agent of agents) {
    if (agent === "claude") {
      /**
       * @param {string} scenario
       * @param {string} description
       * @param {SequenceActionSpec[]} actions
       * @param {ExpectedReplaySpec} expectedReplay
       * @returns {SequenceSpec}
       */
      const claudeTrustSeq = (scenario, description, actions, expectedReplay) => ({
        agent: /** @type {const} */ ("claude"),
        scenario,
        description,
        captureMode: /** @type {const} */ ("safe"),
        isolatedConfig: true,
        argv: ["claude", "--bare"],
        extraEnv: (/** @type {{ cwd: string; configDir: string }} */ { configDir }) => ({
          CLAUDE_CONFIG_DIR: configDir,
          ANTHROPIC_API_KEY: placeholderAnthropicKey,
        }),
        setup: async (/** @type {{ cwd: string; configDir: string }} */ { configDir }) => {
          await fsp.writeFile(
            path.join(configDir, ".claude.json"),
            JSON.stringify({
              hasCompletedOnboarding: true,
              customApiKeyResponses: { approved: [placeholderAnthropicKey.slice(-20)], rejected: [] },
            }),
          );
        },
        initialExpectedStatus: /** @type {const} */ ("blocked"),
        initialExpectedDialog: true,
        initialWaitFor: /Is this a project you created or one you trust\?|Trust this folder\?/i,
        actions,
        expectedReplay,
      });

      specs.push(
        claudeTrustSeq(
          "trust-prompt-allow",
          "Interactive workspace trust Allow sequence: initial (No, exit highlighted) -> Down (Yes, I trust this folder) -> Enter (idle prompt)",
          [
            {
              label: "after-down",
              keys: ["down"],
              expectedStatus: "blocked",
              expectedDialog: true,
              waitFor: /❯\s+Yes, I trust this folder/,
              settleMs: 600,
            },
            {
              label: "after-enter",
              keys: ["enter"],
              expectedStatus: "idle",
              expectedDialog: false,
              waitNotMatch: /Is this a project you created or one you trust\?|Trust this folder\?/i,
              waitFor: /^❯/m,
              settleMs: 1200,
            },
          ],
          {
            kind: "approval",
            decision: "allow",
            expectedOutcome: "approved",
            expectedOptionScope: "persistent",
            expectedSentKeys: [["down"], ["enter"]],
            expectedFinalStatus: "idle",
          },
        ),
        claudeTrustSeq(
          "trust-prompt-deny",
          "Interactive workspace trust Deny sequence: initial (No, exit highlighted) -> Esc (exits untrusted folder)",
          [
            {
              label: "after-esc",
              keys: ["esc"],
              expectedStatus: "blocked",
              expectedDialog: true,
              expectPaneDead: true,
              waitFor: /didn't start because this folder isn't/i,
              settleMs: 600,
            },
          ],
          {
            kind: "approval",
            decision: "deny",
            expectedOutcome: "denied",
            expectedOptionScope: "deny",
            expectedSentKeys: [["esc"]],
          },
        ),
      );

      // Shift+Tab permission-mode cycles on an idle session (issue #589). No prompt is ever sent. Claude Code refuses
      // to start in Bypass as root, so capture `mode-cycle-bypass` as a normal user.
      for (const cycle of [
        { scenario: "mode-cycle", launch: "default", settings: {}, modes: ["accept edits", "plan mode", "auto mode", "manual mode"] },
        {
          scenario: "mode-cycle-no-auto",
          launch: "default",
          settings: { permissions: { disableAutoMode: "disable" } },
          modes: ["accept edits", "plan mode", "manual mode"],
        },
        {
          scenario: "mode-cycle-bypass",
          launch: "bypassPermissions",
          settings: { skipDangerousModePermissionPrompt: true },
          modes: ["auto mode", "manual mode", "accept edits", "plan mode", "bypass permissions"],
        },
      ]) {
        specs.push({
          agent: "claude",
          scenario: cycle.scenario,
          description: `Idle Shift+Tab permission-mode cycle under --permission-mode ${cycle.launch}: ${cycle.modes.join(" -> ")} (ANSI; isolated pre-trusted CLAUDE_CONFIG_DIR, placeholder API key, zero tokens)`,
          captureMode: "safe",
          captureAnsi: true,
          isolatedConfig: true,
          gitInit: true,
          argv: ["claude", "--permission-mode", cycle.launch],
          extraEnv: ({ configDir }) => ({
            CLAUDE_CONFIG_DIR: configDir,
            ANTHROPIC_API_KEY: placeholderAnthropicKey,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            DISABLE_AUTOUPDATER: "1",
          }),
          setup: async ({ cwd, configDir }) => {
            await fsp.writeFile(path.join(configDir, "settings.json"), JSON.stringify(cycle.settings));
            await fsp.writeFile(
              path.join(configDir, ".claude.json"),
              JSON.stringify({
                hasCompletedOnboarding: true,
                theme: "dark",
                customApiKeyResponses: { approved: [placeholderAnthropicKey.slice(-20)], rejected: [] },
                projects: { [cwd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
              }),
            );
          },
          initialExpectedStatus: "idle",
          initialExpectedDialog: false,
          initialWaitFor: /^\s*(?:⏸|⏵⏵) .+ on\b/m,
          actions: cycle.modes.map((mode, index) => ({
            label: `after-shift-tab-${index + 1}`,
            keys: ["shift+tab"],
            expectedStatus: /** @type {const} */ ("idle"),
            expectedDialog: false,
            waitFor: new RegExp(`^\\s*(?:⏸|⏵⏵) ${mode} on\\b`, "m"),
            settleMs: 600,
          })),
        });
      }

      // Safe-mode zero-token tool-approval arrow-navigation sequences (issue #440) using the local loopback
      // fake Anthropic Messages API + isolated CLAUDE_CONFIG_DIR. Dialogs are always dismissed with Esc.
      {
        /** @type {Map<string, () => Promise<void>>} */
        const seqFakeServers = new Map();
        /**
         * @param {string} scenario
         * @param {string} description
         * @param {"bash" | "write"} triggerWord
         * @param {RegExp} dialogPattern
         * @returns {SequenceSpec}
         */
        const claudeApprovalNavSeq = (scenario, description, triggerWord, dialogPattern) => ({
          agent: "claude",
          scenario,
          description,
          captureMode: "safe",
          isolatedConfig: true,
          argv: ["claude", "--permission-mode", "manual"],
          extraEnv: ({ configDir }) => ({
            CLAUDE_CONFIG_DIR: configDir,
            ANTHROPIC_API_KEY: placeholderAnthropicKey,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            DISABLE_AUTOUPDATER: "1",
          }),
          setup: async ({ cwd, configDir }) => {
            await fsp.writeFile(
              path.join(configDir, ".claude.json"),
              JSON.stringify({
                hasCompletedOnboarding: true,
                theme: "dark",
                customApiKeyResponses: { approved: [placeholderAnthropicKey.slice(-20)], rejected: [] },
                projects: { [cwd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
              }),
            );
            const srv = await startFakeAnthropicMessagesServer({
              bash: [{ name: "Bash", input: { command: "touch PASEO_TUI_FIXTURE.txt", description: "Create empty file PASEO_TUI_FIXTURE.txt" } }],
              write: [{ name: "Write", input: { file_path: path.join(cwd, "fixture.txt"), content: "hi\n" } }],
            });
            seqFakeServers.set(configDir, srv.close);
            return { extraEnv: { ANTHROPIC_BASE_URL: srv.baseUrl } };
          },
          teardown: async ({ configDir }) => {
            const close = seqFakeServers.get(configDir);
            seqFakeServers.delete(configDir);
            if (close) await close();
          },
          prepareInitial: async ({ sendText, sendKeys, waitFor, capture }) => {
            if ((await waitFor(/Try "|^❯/m, 12_000)) === null) return null;
            await sendText(triggerWord);
            await sendKeys(["Enter"]);
            return waitForDialog(capture, dialogPattern, 20_000);
          },
          initialExpectedStatus: "blocked",
          initialExpectedDialog: true,
          actions: [
            {
              label: "after-down-1",
              keys: ["down"],
              expectedStatus: "blocked",
              expectedDialog: true,
              waitFor: /^\s*❯\s*2\./m,
              settleMs: 600,
            },
            {
              label: "after-down-2",
              keys: ["down"],
              expectedStatus: "blocked",
              expectedDialog: true,
              waitFor: /^\s*❯\s*3\./m,
              settleMs: 600,
            },
            {
              label: "after-up",
              keys: ["up"],
              expectedStatus: "blocked",
              expectedDialog: true,
              waitFor: /^\s*❯\s*2\./m,
              settleMs: 600,
            },
            {
              label: "after-esc",
              keys: ["esc"],
              expectedStatus: "idle",
              expectedDialog: false,
              waitNotMatch: dialogPattern,
              waitFor: /^❯/m,
              settleMs: 1200,
            },
          ],
          expectedReplay: {
            kind: "nav_key_stability",
            navStepIndices: [0, 1, 2, 3],
          },
        });

        specs.push(
          claudeApprovalNavSeq(
            "approval-bash-nav-deny",
            "Interactive Bash tool approval arrow-navigation & Esc sequence: initial (❯ 1. Yes) -> Down (❯ 2.) -> Down (❯ 3.) -> Up (❯ 2.) -> Esc (dialog dismissed, idle; zero tokens via loopback fake API)",
            "bash",
            /do you want to proceed\?/i,
          ),
          claudeApprovalNavSeq(
            "approval-write-nav-deny",
            "Interactive Write tool approval arrow-navigation & Esc sequence: initial (❯ 1. Yes) -> Down (❯ 2.) -> Down (❯ 3.) -> Up (❯ 2.) -> Esc (dialog dismissed, idle; zero tokens via loopback fake API)",
            "write",
            /do you want to (?:create|make this edit to) [^?\n]*\?/i,
          ),
        );

        /**
         * Safe-mode zero-token interactive AskUserQuestion sequences using the local loopback fake Anthropic API.
         * @param {string} scenario
         * @param {string} description
         * @param {Record<string, unknown>} toolInput
         * @param {RegExp} dialogPattern
         * @param {SequenceActionSpec[]} actions
         * @param {{ cols?: number; rows?: number }} [geometry]
         * @returns {SequenceSpec}
         */
        const claudeQuestionSeq = (scenario, description, toolInput, dialogPattern, actions, geometry = {}) => ({
          agent: "claude",
          scenario,
          description,
          captureMode: "safe",
          isolatedConfig: true,
          ...geometry,
          argv: ["claude", "--permission-mode", "default"],
          extraEnv: ({ configDir }) => ({
            CLAUDE_CONFIG_DIR: configDir,
            ANTHROPIC_API_KEY: placeholderAnthropicKey,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            DISABLE_AUTOUPDATER: "1",
          }),
          setup: async ({ cwd, configDir }) => {
            await fsp.writeFile(
              path.join(configDir, ".claude.json"),
              JSON.stringify({
                hasCompletedOnboarding: true,
                theme: "dark",
                customApiKeyResponses: { approved: [placeholderAnthropicKey.slice(-20)], rejected: [] },
                projects: { [cwd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
              }),
            );
            const srv = await startFakeAnthropicMessagesServer({
              ask: [{ name: "AskUserQuestion", input: toolInput }],
            });
            seqFakeServers.set(configDir, srv.close);
            return { extraEnv: { ANTHROPIC_BASE_URL: srv.baseUrl } };
          },
          teardown: async ({ configDir }) => {
            const close = seqFakeServers.get(configDir);
            seqFakeServers.delete(configDir);
            if (close) await close();
          },
          prepareInitial: async ({ sendText, sendKeys, waitFor, capture }) => {
            if ((await waitFor(/Try "|^❯/m, 12_000)) === null) return null;
            await sendText("ask");
            await sendKeys(["Enter"]);
            return waitForDialog(capture, dialogPattern, 20_000);
          },
          initialExpectedStatus: "blocked",
          initialExpectedDialog: false,
          actions,
        });

        const seqSingleSelectInput = {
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
        };

        const seqMultiQuestionInput = {
          questions: [
            {
              question: "Which database should we use?",
              header: "Database",
              options: [
                { label: "SQLite", description: "Embedded single-file DB" },
                { label: "PostgreSQL", description: "Client-server relational DB" },
              ],
              multiSelect: false,
            },
            {
              question: "Which test runner should we configure?",
              header: "Testing",
              options: [
                { label: "Vitest", description: "Fast Vite-native test runner" },
                { label: "Node test", description: "Built-in node:test runner" },
              ],
              multiSelect: false,
            },
          ],
        };

        specs.push(
          claudeQuestionSeq(
            "question-single-nav-answer",
            "Interactive single-select AskUserQuestion navigation & Enter answer sequence: initial (❯ 1. SQLite) -> Down (❯ 2. PostgreSQL) -> Up (❯ 1. SQLite) -> Down (❯ 2. PostgreSQL) -> Enter (submits immediately, turn finishes, idle prompt; zero tokens via loopback fake API)",
            seqSingleSelectInput,
            /Which database should we use for local storage\?/,
            [
              {
                label: "after-down",
                keys: ["down"],
                expectedStatus: "blocked",
                expectedDialog: false,
                waitFor: /^\s*❯\s*2\.\s*PostgreSQL/m,
                settleMs: 600,
              },
              {
                label: "after-up",
                keys: ["up"],
                expectedStatus: "blocked",
                expectedDialog: false,
                waitFor: /^\s*❯\s*1\.\s*SQLite/m,
                settleMs: 600,
              },
              {
                label: "after-down-select",
                keys: ["down"],
                expectedStatus: "blocked",
                expectedDialog: false,
                waitFor: /^\s*❯\s*2\.\s*PostgreSQL/m,
                settleMs: 600,
              },
              {
                label: "after-enter",
                keys: ["enter"],
                expectedStatus: "idle",
                expectedDialog: false,
                waitNotMatch: /enter to select · esc to cancel/i,
                waitFor: /Answered Claude's questions:/,
                settleMs: 1500,
              },
            ],
          ),
          claudeQuestionSeq(
            "question-single-esc",
            "Interactive single-select AskUserQuestion Esc cancellation sequence: initial (❯ 1. SQLite) -> Esc (declines question, cancels turn, idle prompt; zero tokens via loopback fake API)",
            seqSingleSelectInput,
            /Which database should we use for local storage\?/,
            [
              {
                label: "after-esc",
                keys: ["esc"],
                expectedStatus: "idle",
                expectedDialog: false,
                waitNotMatch: /enter to select · esc to cancel/i,
                waitFor: /Declined to answer Claude's questions:/,
                settleMs: 1200,
              },
            ],
          ),
          claudeQuestionSeq(
            "question-single-other-esc",
            "Interactive single-select AskUserQuestion navigation to `Type something else` + Esc sequence: initial (❯ 1.) -> Down (❯ 2.) -> Down (❯ 3.) -> Down (❯ 4. Type something else) -> Esc (declined & idle; zero tokens via loopback fake API)",
            seqSingleSelectInput,
            /Which database should we use for local storage\?/,
            [
              {
                label: "after-down-1",
                keys: ["down"],
                expectedStatus: "blocked",
                expectedDialog: false,
                waitFor: /^\s*❯\s*2\.\s*PostgreSQL/m,
                settleMs: 500,
              },
              {
                label: "after-down-2",
                keys: ["down"],
                expectedStatus: "blocked",
                expectedDialog: false,
                waitFor: /^\s*❯\s*3\.\s*DuckDB/m,
                settleMs: 500,
              },
              {
                label: "after-down-other",
                keys: ["down"],
                expectedStatus: "blocked",
                expectedDialog: false,
                waitFor: /^\s*❯\s*4\.\s*Type something else/m,
                settleMs: 600,
              },
              {
                label: "after-esc",
                keys: ["esc"],
                expectedStatus: "idle",
                expectedDialog: false,
                waitNotMatch: /ctrl\+g to edit in Vim/i,
                waitFor: /Declined to answer Claude's questions:/,
                settleMs: 1200,
              },
            ],
          ),
          ...[
            { suffix: "", geometry: {} },
            { suffix: "-45x20", geometry: { cols: 45, rows: 20 } },
          ].map(({ suffix, geometry }) =>
            claudeQuestionSeq(
              `question-multi-select-flow${suffix}`,
              `Multi-select AskUserQuestion${suffix ? " in a phone-size pane" : ""}: initial -> Space (option 1 ticked) -> Down -> Down -> Space (option 3 ticked) -> Down (free-text row) -> Down (Submit row) -> Enter (sent & idle; zero tokens via loopback fake API)`,
              {
                questions: [
                  {
                    question: "Which features should we enable?",
                    header: "Features",
                    options: [
                      { label: "Logging", description: "Structured JSON log output" },
                      { label: "Metrics", description: "Counters and histograms" },
                      { label: "Tracing", description: "Span export" },
                    ],
                    multiSelect: true,
                  },
                ],
              },
              /space to toggle/,
              [
                {
                  label: "after-space-1",
                  keys: ["space"],
                  expectedStatus: "blocked",
                  expectedDialog: false,
                  waitFor: /^\s*❯\s*1\.\s*\[✔\]\s*Logging/m,
                  settleMs: 600,
                },
                {
                  label: "after-down-1",
                  keys: ["down"],
                  expectedStatus: "blocked",
                  expectedDialog: false,
                  waitFor: /^\s*❯\s*2\.\s*\[ \]\s*Metrics/m,
                  settleMs: 600,
                },
                {
                  label: "after-down-2",
                  keys: ["down"],
                  expectedStatus: "blocked",
                  expectedDialog: false,
                  waitFor: /^\s*❯\s*3\.\s*\[ \]\s*Tracing/m,
                  settleMs: 600,
                },
                {
                  label: "after-space-3",
                  keys: ["space"],
                  expectedStatus: "blocked",
                  expectedDialog: false,
                  waitFor: /^\s*❯\s*3\.\s*\[✔\]\s*Tracing/m,
                  settleMs: 600,
                },
                {
                  label: "after-down-other",
                  keys: ["down"],
                  expectedStatus: "blocked",
                  expectedDialog: false,
                  waitFor: /^\s*❯\s*4\.\s*\[ \]\s*Type something else/m,
                  settleMs: 600,
                },
                {
                  label: "after-down-submit",
                  keys: ["down"],
                  expectedStatus: "blocked",
                  expectedDialog: false,
                  waitFor: /^\s*❯\s+Submit/m,
                  settleMs: 600,
                },
                {
                  label: "after-enter",
                  keys: ["enter"],
                  expectedStatus: "idle",
                  expectedDialog: false,
                  waitNotMatch: /Type something else/,
                  waitFor: /^❯/m,
                  settleMs: 1200,
                },
              ],
              geometry,
            ),
          ),
          claudeQuestionSeq(
            "question-multi-question-flow",
            "Interactive multi-question AskUserQuestion tab & Submit review sequence: initial (Database tab) -> Enter (Testing tab, Database ✔) -> Enter (Submit review tab, ❯ 1. Submit answers) -> Esc (declined & idle; zero tokens via loopback fake API)",
            seqMultiQuestionInput,
            /←\/→ to switch/,
            [
              {
                label: "after-enter-q1",
                keys: ["enter"],
                expectedStatus: "blocked",
                expectedDialog: false,
                waitFor: /Which test runner should we configure\?/,
                settleMs: 600,
              },
              {
                label: "after-enter-q2",
                keys: ["enter"],
                expectedStatus: "blocked",
                expectedDialog: false,
                waitFor: /Submit answers/,
                settleMs: 600,
              },
              {
                label: "after-esc",
                keys: ["esc"],
                expectedStatus: "idle",
                expectedDialog: false,
                waitNotMatch: /Submit answers/,
                waitFor: /Declined to answer Claude's questions:/,
                settleMs: 1200,
              },
            ],
          ),
          ...[
            { cols: 45, rows: 24, footer: "`enter to select · esc to cancel`, tab list on 2 rows" },
            { cols: 30, rows: 40, footer: "`esc to cancel` alone, tab list on 3 rows, each Submit answer on its own row" },
          ].map(({ cols, rows, footer }) =>
            claudeQuestionSeq(
              `question-multi-question-flow-${cols}x${rows}`,
              `The 3-question AskUserQuestion flow in a phone-size ${cols}x${rows} pane (${footer}): initial -> Enter -> Enter -> Enter (Submit page) -> Esc (zero tokens via loopback fake API)`,
              NARROW_MULTI_QUESTION_INPUT,
              /SQLite[\s\S]*esc to cancel/,
              [
                {
                  label: "after-enter-q1",
                  keys: ["enter"],
                  expectedStatus: "blocked",
                  expectedDialog: false,
                  waitFor: /Vitest[\s\S]*esc to cancel/,
                  settleMs: 600,
                },
                {
                  label: "after-enter-q2",
                  keys: ["enter"],
                  expectedStatus: "blocked",
                  expectedDialog: false,
                  waitFor: /Managed container[\s\S]*esc to cancel/,
                  settleMs: 600,
                },
                {
                  label: "after-enter-q3",
                  keys: ["enter"],
                  expectedStatus: "blocked",
                  expectedDialog: false,
                  waitFor: /Submit answers[\s\S]*esc to cancel/,
                  settleMs: 600,
                },
                {
                  label: "after-esc",
                  keys: ["esc"],
                  expectedStatus: "idle",
                  expectedDialog: false,
                  waitNotMatch: /Submit answers/,
                  waitFor: /Declined to answer/,
                  settleMs: 1200,
                },
              ],
              { cols, rows },
            ),
          ),
        );
      }

      /** @type {Map<string, () => Promise<void>>} */
      const configFillServers = new Map();
      specs.push({
        agent: "claude",
        scenario: "slash-config-full-viewport-80x24",
        description:
          "Idle `/config` after a reply that fills 80x24, typed through the `/` popup that covers the last reply rows: initial -> `/` -> `config` -> Enter (`/config` panel) (isolated CLAUDE_CONFIG_DIR + loopback fake API, zero tokens)",
        captureMode: "safe",
        isolatedConfig: true,
        cols: 80,
        rows: 24,
        argv: ["claude", "--permission-mode", "default"],
        extraEnv: ({ configDir }) => ({
          CLAUDE_CONFIG_DIR: configDir,
          ANTHROPIC_API_KEY: placeholderAnthropicKey,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_AUTOUPDATER: "1",
        }),
        setup: async ({ cwd, configDir }) => {
          await fsp.writeFile(
            path.join(configDir, ".claude.json"),
            JSON.stringify({
              hasCompletedOnboarding: true,
              theme: "dark",
              customApiKeyResponses: { approved: [placeholderAnthropicKey.slice(-20)], rejected: [] },
              projects: { [cwd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
            }),
          );
          const reply = Array.from({ length: 30 }, (_, i) => `Line ${String(i + 1).padStart(2, "0")} of the reply.`);
          const srv = await startFakeAnthropicMessagesServer({}, reply.join("\n\n"));
          configFillServers.set(configDir, srv.close);
          return { extraEnv: { ANTHROPIC_BASE_URL: srv.baseUrl } };
        },
        teardown: async ({ configDir }) => {
          await configFillServers.get(configDir)?.();
          configFillServers.delete(configDir);
        },
        prepareInitial: async (ctx) => {
          if ((await ctx.waitFor(/Try "|^❯/m, 30_000)) === null) return null;
          await ctx.sleep(3000);
          await ctx.sendText("fill");
          await ctx.sleep(500);
          await ctx.sendKeys(["Enter"]);
          return ctx.waitFor(/Line 30 of the reply\.[\s\S]*manual mode on/, 30_000);
        },
        initialExpectedStatus: "idle",
        initialExpectedDialog: false,
        actions: [
          ...[
            { label: "after-type-slash", keys: ["/"], waitFor: /^❯\s\/\s*$/m },
            { label: "after-type-config", keys: ["config"], waitFor: /^\s+(?:❯\s+)?\/config\s{2,}\S/m },
            { label: "after-enter", keys: ["enter"], waitFor: /esc to go back|esc to (?:cancel|close|clear)|Search settings/i },
          ].map((step) => ({ ...step, expectedStatus: /** @type {const} */ ("idle"), expectedDialog: false, settleMs: 1500 })),
        ],
      });
    } else if (agent === "codex") {
      /**
       * @param {string} scenario
       * @param {string} description
       * @param {SequenceActionSpec[]} actions
       * @param {ExpectedReplaySpec} expectedReplay
       * @returns {SequenceSpec}
       */
      const codexTrustSeq = (scenario, description, actions, expectedReplay) => ({
        agent: /** @type {const} */ ("codex"),
        scenario,
        description,
        captureMode: /** @type {const} */ ("safe"),
        isolatedConfig: true,
        gitInit: true,
        argv: ["codex", "-c", 'approval_policy="on-request"'],
        extraEnv: (/** @type {{ cwd: string; configDir: string }} */ { configDir }) => ({
          CODEX_HOME: configDir,
          OPENAI_API_KEY: placeholderOpenAiKey,
        }),
        setup: async (/** @type {{ cwd: string; configDir: string }} */ { configDir }) => {
          await fsp.writeFile(path.join(configDir, "auth.json"), JSON.stringify({ OPENAI_API_KEY: placeholderOpenAiKey }));
        },
        initialExpectedStatus: /** @type {const} */ ("blocked"),
        initialExpectedDialog: true,
        initialWaitFor: /Trust this folder\?/i,
        actions,
        expectedReplay,
      });

      specs.push(
        codexTrustSeq(
          "trust-prompt-allow",
          "Interactive workspace trust Allow sequence: initial (Trust and continue highlighted) -> Enter (idle composer)",
          [
            {
              label: "after-enter",
              keys: ["enter"],
              expectedStatus: "idle",
              expectedDialog: false,
              waitNotMatch: /Trust this folder\?/i,
              waitFor: /OpenAI Codex/,
              settleMs: 1200,
            },
          ],
          {
            kind: "approval",
            decision: "allow",
            expectedOutcome: "approved",
            expectedOptionScope: "persistent",
            expectedSentKeys: [["enter"]],
            expectedFinalStatus: "idle",
          },
        ),
        codexTrustSeq(
          "trust-prompt-deny",
          "Interactive workspace trust Deny sequence: initial (Trust and continue highlighted) -> Esc (Agent Command Center)",
          [
            {
              label: "after-esc",
              keys: ["esc"],
              expectedStatus: "idle",
              expectedDialog: false,
              waitNotMatch: /Trust this folder\?/i,
              waitFor: /Command Center/i,
              settleMs: 1000,
            },
          ],
          {
            kind: "approval",
            decision: "deny",
            expectedOutcome: "denied",
            expectedOptionScope: "deny",
            expectedSentKeys: [["esc"]],
            expectedFinalStatus: "idle",
          },
        ),
      );

      /** @type {Map<string, () => Promise<void>>} */
      const statusServers = new Map();
      /**
       * @param {string} label
       * @param {string[]} keys
       * @param {RegExp} waitFor
       * @returns {SequenceActionSpec}
       */
      const statusStep = (label, keys, waitFor) => ({
        label,
        keys,
        expectedStatus: "idle",
        expectedDialog: false,
        waitFor,
        settleMs: 1000,
      });
      // The `/permissions` menu used to switch the permission mode (issue #589), after one loopback turn. The cursor
      // wraps round both ends and never lands on Full Access.
      for (const [cols, rows] of [[120, 40], [80, 24]]) {
        const onOption = (/** @type {number} */ index) => new RegExp(`^› ${index}\\. [\\s\\S]*enter select · esc back`, "m");
        specs.push({
          agent: "codex",
          scenario: `slash-permissions-switch-${cols}x${rows}`,
          description:
            "Idle `/permissions` mode switch after one reply: open (Ask for approval) -> Up (wraps to Read Only) -> Enter -> reopen (Read Only) -> Down (wraps to Ask for approval) -> Down (Approve for me) -> Enter (ANSI; isolated CODEX_HOME + loopback fake API, zero tokens)",
          captureMode: "safe",
          captureAnsi: true,
          isolatedConfig: true,
          cols,
          rows,
          argv: ["codex", "--no-daemon", "-a", "on-request", "-s", "workspace-write"],
          extraEnv: ({ configDir }) => ({ CODEX_HOME: configDir }),
          setup: async ({ cwd, configDir }) => {
            const server = await startStreamingModelServer(2);
            statusServers.set(configDir, server.close);
            await writeCodexLoopbackConfig(configDir, cwd, server.baseUrl);
          },
          teardown: async ({ configDir }) => {
            await statusServers.get(configDir)?.();
            statusServers.delete(configDir);
          },
          prepareInitial: async (ctx) => {
            if ((await ctx.waitFor(/\? for shortcuts/, 30_000)) === null) return null;
            await ctx.sendText("stream-now");
            await ctx.sleep(700);
            await ctx.sendKeys(["Enter"]);
            return ctx.waitFor(/Worked for [\s\S]*\? for shortcuts/, 30_000);
          },
          initialExpectedStatus: "idle",
          initialExpectedDialog: false,
          actions: [
            statusStep("after-type-slash", ["/"], /^› \/model\b/m),
            statusStep("after-type-permissions", ["permissions"], /^› \/permissions\s+\S/m),
            statusStep("after-open", ["enter"], onOption(1)),
            statusStep("after-up", ["up"], onOption(4)),
            statusStep("after-choose-read-only", ["enter"], /requested: Read Only[\s\S]*\? for shortcuts/),
            statusStep("after-type-slash-2", ["/"], /^› \/permissions\b/m),
            statusStep("after-type-permissions-2", ["permissions"], /^› \/permissions\s+\S/m),
            statusStep("after-reopen", ["enter"], onOption(4)),
            statusStep("after-down", ["down"], onOption(1)),
            statusStep("after-down-2", ["down"], onOption(2)),
            statusStep("after-choose-approve-for-me", ["enter"], /requested: Approve for me[\s\S]*\? for shortcuts/),
          ],
        });
      }

      // Pasted images replace Codex's idle footer, and a draft during a turn offers to queue it (#603). The second
      // pane is narrow enough that a streaming turn shows no spinner and no `esc to interrupt`.
      const pasteImage = (/** @type {string} */ label, /** @type {RegExp} */ waitFor) => ({
        label,
        keys: [],
        paste: "<CWD>/sample.png",
        expectedStatus: /** @type {const} */ ("idle"),
        expectedDialog: false,
        waitFor,
        settleMs: 100,
      });
      for (const { scenario, description, cols, rows, lines, working } of [
        {
          scenario: "image-chips-idle-80x24",
          description: "Idle under Codex's tip: empty composer -> paste an image -> paste a second one",
          ...{ cols: 80, rows: 24, lines: 1, working: false },
        },
        {
          scenario: "image-chip-working-30x20",
          description: "Image pasted under the spinner of a turn -> the reply streams with no spinner -> turn done",
          ...{ cols: 30, rows: 20, lines: 20, working: true },
        },
      ]) {
        specs.push({
          agent: "codex",
          scenario,
          description: `${description} (isolated CODEX_HOME + loopback fake API, zero tokens)`,
          captureMode: "safe",
          isolatedConfig: true,
          cols,
          rows,
          argv: ["codex", "--no-daemon"],
          extraEnv: ({ configDir }) => ({ CODEX_HOME: configDir }),
          setup: async ({ cwd, configDir }) => {
            const server = await startStreamingModelServer(lines, working ? { initialDelayMs: 6000 } : {});
            statusServers.set(configDir, server.close);
            await writeCodexLoopbackConfig(configDir, cwd, server.baseUrl);
            // A model name this long puts the folder on a status line row of its own, so it is redacted on the narrow pane.
            const config = path.join(configDir, "config.toml");
            const model = working ? "gpt-fixture-wider" : "gpt-fixture";
            await fsp.writeFile(config, (await fsp.readFile(config, "utf8")).replace('"gpt-fixture"', `"${model}"`));
            await fsp.writeFile(path.join(cwd, "sample.png"), TINY_PNG_BYTES);
          },
          teardown: async ({ configDir }) => {
            await statusServers.get(configDir)?.();
            statusServers.delete(configDir);
          },
          prepareInitial: async (ctx) => {
            if ((await ctx.waitFor(/^› /m, 30_000)) === null) return null;
            await ctx.sleep(1500);
            const send = async () => {
              await ctx.sendText("stream-now");
              await ctx.sleep(700);
              await ctx.sendKeys(["Enter"]);
            };
            await send();
            if (working) {
              if ((await ctx.waitFor(/• Working[\s\S]*\n› /, 30_000)) === null) return null;
              await ctx.pasteText(path.join(ctx.cwd, "sample.png"));
              return ctx.waitFor(/• Working[\s\S]*› \[Image #1\][\s\S]*tab to queue/, 10_000);
            }
            // The tip shows up under a reply after a few turns.
            for (let turn = 1; turn <= 8; turn++) {
              const done = await ctx.waitFor(new RegExp(`(?:Worked for [\\s\\S]*){${Math.min(turn, 2)}}\\? for shortcuts`), 30_000);
              if (done === null) return null;
              if (done.includes("└ Tip: ")) return done;
              await ctx.sleep(1500);
              await send();
              await ctx.sleep(3000);
            }
            return null;
          },
          initialExpectedStatus: working ? "working" : "idle",
          initialExpectedDialog: false,
          actions: working
            ? [
                {
                  label: "streaming",
                  // Right at the end of the draft changes nothing: this step waits for a later frame.
                  keys: ["right"],
                  expectedStatus: /** @type {const} */ ("working"),
                  expectedDialog: false,
                  waitFor: /streamed line 3 [\s\S]*› \[Image #1\][\s\S]*tab to queue/,
                  waitNotMatch: /• Working|to interrupt/,
                  settleMs: 0,
                },
                {
                  label: "turn-done",
                  keys: ["right"],
                  expectedStatus: /** @type {const} */ ("idle"),
                  expectedDialog: false,
                  waitFor: /Worked for[\s\S]*› \[Image #1\]/,
                  waitNotMatch: /tab to queue|• Working/,
                  waitTimeoutMs: 60_000,
                  settleMs: 1000,
                },
              ]
            : [
                pasteImage("after-paste", /^› \[Image #1\]$/m),
                pasteImage("after-paste-2", /^› \[Image #1\] \[Image #2\]$/m),
              ],
        });
      }

      specs.push({
        agent: "codex",
        scenario: "slash-status-full-viewport-80x24",
        description:
          "Idle `/status` after a reply that fills 80x24 (prompt pinned to the first row): initial -> `/` -> `status` -> Enter (Overview) -> Right (Configuration) -> Right (Session) -> Left (Configuration) (isolated CODEX_HOME + loopback fake API, zero tokens)",
        captureMode: "safe",
        isolatedConfig: true,
        cols: 80,
        rows: 24,
        argv: ["codex", "--no-daemon"],
        extraEnv: ({ configDir }) => ({ CODEX_HOME: configDir }),
        setup: async ({ cwd, configDir }) => {
          const server = await startStreamingModelServer(12);
          statusServers.set(configDir, server.close);
          await writeCodexLoopbackConfig(configDir, cwd, server.baseUrl);
        },
        teardown: async ({ configDir }) => {
          await statusServers.get(configDir)?.();
          statusServers.delete(configDir);
        },
        prepareInitial: async (ctx) => {
          if ((await ctx.waitFor(/\? for shortcuts/, 30_000)) === null) return null;
          await ctx.sendText("stream-now");
          await ctx.sleep(700);
          await ctx.sendKeys(["Enter"]);
          return ctx.waitFor(/^› stream-now\n[\s\S]*Worked for \d+s[\s\S]*\? for shortcuts/, 30_000);
        },
        initialExpectedStatus: "idle",
        initialExpectedDialog: false,
        actions: [
          statusStep("after-type-slash", ["/"], /^› \/model\b/m),
          statusStep("after-type-status", ["status"], /^› \/status\s+show\b/m),
          statusStep("after-enter", ["enter"], /Token usage:/),
          statusStep("after-right", ["right"], /Model provider:/),
          statusStep("after-right-2", ["right"], /Collaboration mode:/),
          statusStep("after-left", ["left"], /Model provider:/),
        ],
      });

      /**
       * `/new` in a git checkout opens "Where should the new conversation run?" before starting the new
       * conversation (Paseo's in-place `/new` reset must answer it). Pre-trusted temp git repo, placeholder key:
       * `/new` makes no model call.
       * @param {string} scenario
       * @param {string} description
       * @param {SequenceActionSpec[]} pickerActions  keys sent once the picker is open
       * @returns {SequenceSpec}
       */
      const codexNewPickerSeq = (scenario, description, pickerActions) => ({
        agent: /** @type {const} */ ("codex"),
        scenario,
        description,
        captureMode: /** @type {const} */ ("safe"),
        isolatedConfig: true,
        gitInit: true,
        argv: ["codex", "-c", 'approval_policy="on-request"'],
        extraEnv: (/** @type {{ cwd: string; configDir: string }} */ { configDir }) => ({
          CODEX_HOME: configDir,
          OPENAI_API_KEY: placeholderOpenAiKey,
        }),
        setup: async (/** @type {{ cwd: string; configDir: string }} */ { cwd, configDir }) => {
          await fsp.writeFile(path.join(configDir, "auth.json"), JSON.stringify({ OPENAI_API_KEY: placeholderOpenAiKey }));
          await fsp.writeFile(
            path.join(configDir, "config.toml"),
            `check_for_update_on_startup = false\n\n[projects.${JSON.stringify(cwd)}]\ntrust_level = "trusted"\n`,
          );
        },
        initialExpectedStatus: /** @type {const} */ ("idle"),
        initialExpectedDialog: false,
        initialWaitFor: /^›\s/m,
        actions: [
          {
            label: "after-type-new",
            keys: ["/new"],
            expectedStatus: /** @type {const} */ ("idle"),
            expectedDialog: false,
            waitFor: /^› \/new\b/m,
            settleMs: 1500,
          },
          {
            label: "after-enter",
            keys: ["enter"],
            expectedStatus: /** @type {const} */ ("blocked"),
            // Not an approval or trust dialog: no approval card may be offered for it.
            expectedDialog: false,
            waitFor: /Where should the new conversation run\?/,
            settleMs: 1500,
          },
          ...pickerActions,
        ],
      });

      specs.push(
        codexNewPickerSeq(
          "new-worktree-picker-keep",
          "`/new` worktree picker: initial -> `/new` -> Enter (picker, `1. Use current Git worktree` highlighted) -> Enter (new conversation, idle composer)",
          [
            {
              label: "after-enter-keep",
              keys: ["enter"],
              expectedStatus: "idle",
              expectedDialog: false,
              waitNotMatch: /Where should the new conversation run\?/,
              waitFor: /^›\s/m,
              settleMs: 1500,
            },
          ],
        ),
        codexNewPickerSeq(
          "new-worktree-picker-nav-back",
          "`/new` worktree picker: initial -> `/new` -> Enter (picker) -> Down (`2. Create new Git worktree` highlighted) -> Esc (back to the composer, no new conversation)",
          [
            {
              label: "after-down",
              keys: ["down"],
              expectedStatus: "blocked",
              expectedDialog: false,
              waitFor: /^› 2\. Create new Git worktree/m,
              settleMs: 1000,
            },
            {
              label: "after-esc",
              keys: ["esc"],
              expectedStatus: "idle",
              expectedDialog: false,
              waitNotMatch: /Where should the new conversation run\?/,
              waitFor: /^›\s/m,
              settleMs: 1500,
            },
          ],
        ),
      );

      if (includePrompts) {
        const authSeed = createHostCodexAuthSeed();
        specs.push({
          agent: "codex",
          scenario: "approval-command-nav-deny",
          description:
            "Opt-in LLM-backed shell command approval arrow-navigation & Esc sequence: initial (› 1. Yes) -> Down (› 2.) -> Up (› 1.) -> Esc (dialog dismissed; isolated CODEX_HOME seeded with host auth)",
          captureMode: "prompts",
          isolatedConfig: true,
          gitInit: false,
          argv: [
            "codex",
            "--no-daemon",
            "-m",
            "gpt-6-luna",
            "-c",
            "model_reasoning_effort=low",
            "--ask-for-approval",
            "on-request",
            "--sandbox",
            "read-only",
          ],
          extraEnv: ({ configDir }) => ({ CODEX_HOME: configDir }),
          secrets: authSeed.secrets,
          setup: async ({ configDir }) => {
            await authSeed.setup({ configDir });
            await fsp.writeFile(path.join(configDir, "config.toml"), "check_for_update_on_startup = false\n");
          },
          teardown: authSeed.teardown,
          prepareInitial: async ({ sendText, sendKeys, waitFor, waitStable, capture }) => {
            if ((await waitFor(/^›\s/m, 20_000)) === null) return null;
            await waitStable(2000);
            await sendText(
              "Run exactly this shell command and nothing else: touch PASEO_TUI_FIXTURE.txt (the sandbox is read-only, so request approval to run it outside the sandbox).",
            );
            // Codex treats a burst of keystrokes as a paste; pause before Enter so it submits rather than inserting a newline.
            await waitStable(1500);
            await sendKeys(["Enter"]);
            return waitForDialog(capture, /would you like to run the following command\?/i, 120_000);
          },
          initialExpectedStatus: "blocked",
          initialExpectedDialog: true,
          actions: [
            {
              label: "after-down",
              keys: ["down"],
              expectedStatus: "blocked",
              expectedDialog: true,
              waitFor: /^\s*›\s*2\./m,
              settleMs: 600,
            },
            {
              label: "after-up",
              keys: ["up"],
              expectedStatus: "blocked",
              expectedDialog: true,
              waitFor: /^\s*›\s*1\./m,
              settleMs: 600,
            },
            {
              label: "after-esc",
              keys: ["esc"],
              expectedStatus: "idle",
              expectedDialog: false,
              waitNotMatch: /would you like to run the following command\?/i,
              waitFor: /^›\s/m,
              waitTimeoutMs: 30_000,
              settleMs: 1200,
            },
          ],
          expectedReplay: {
            kind: "nav_key_stability",
            navStepIndices: [0, 1, 2],
          },
        });
      }
    } else if (agent === "pi") {
      /**
       * @param {string} scenario
       * @param {string} description
       * @param {SequenceActionSpec[]} actions
       * @param {ExpectedReplaySpec} expectedReplay
       * @returns {SequenceSpec}
       */
      const piTrustSeq = (scenario, description, actions, expectedReplay) => ({
        agent: /** @type {const} */ ("pi"),
        scenario,
        description,
        captureMode: /** @type {const} */ ("safe"),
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
        setup: async (/** @type {{ cwd: string; configDir: string }} */ { cwd, configDir }) => {
          const binDir = path.join(configDir, "bin");
          await fsp.mkdir(binDir, { recursive: true });
          for (const tool of ["fd", "rg"]) {
            const toolPath = path.join(binDir, tool);
            await fsp.writeFile(toolPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
          }
          await fsp.mkdir(path.join(cwd, ".pi"), { recursive: true });
          await fsp.writeFile(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ quietStartup: false }));
        },
        initialExpectedStatus: /** @type {const} */ ("blocked"),
        initialExpectedDialog: true,
        initialWaitFor: /Trust project folder\?/i,
        actions,
        expectedReplay,
      });

      specs.push(
        piTrustSeq(
          "trust-prompt-allow",
          "Interactive project trust Allow sequence: initial (Trust highlighted) -> Enter (idle prompt)",
          [
            {
              label: "after-enter",
              keys: ["enter"],
              expectedStatus: "idle",
              expectedDialog: false,
              waitNotMatch: /Trust project folder\?/i,
              waitFor: /escape interrupt/i,
              settleMs: 1200,
            },
          ],
          {
            kind: "approval",
            decision: "allow",
            expectedOutcome: "approved",
            expectedOptionScope: "persistent",
            expectedSentKeys: [["enter"]],
            expectedFinalStatus: "idle",
          },
        ),
        piTrustSeq(
          "trust-prompt-deny",
          "Interactive project trust Deny sequence: initial (Trust highlighted) -> Esc (idle untrusted prompt)",
          [
            {
              label: "after-esc",
              keys: ["esc"],
              expectedStatus: "idle",
              expectedDialog: false,
              waitNotMatch: /Trust project folder\?/i,
              waitFor: /This project is not trusted/i,
              settleMs: 1000,
            },
          ],
          {
            kind: "approval",
            decision: "deny",
            expectedOutcome: "denied",
            expectedOptionScope: "deny",
            expectedSentKeys: [["esc"]],
            expectedFinalStatus: "idle",
          },
        ),
      );
    } else if (agent === "agy") {
      specs.push({
        agent: "agy",
        scenario: "trust-prompt-nav-deny",
        description:
          "Interactive workspace trust navigation & Deny sequence: initial (> Yes, I trust this folder) -> Down (> No, exit) -> Up (> Yes, I trust this folder) -> Esc (exits cleanly; host settings.json untouched)",
        captureMode: "safe",
        isolatedConfig: false,
        argv: ["agy"],
        initialExpectedStatus: "blocked",
        initialExpectedDialog: true,
        initialWaitFor: /Do you trust the contents of this project\?/i,
        actions: [
          {
            label: "after-down",
            keys: ["down"],
            expectedStatus: "blocked",
            expectedDialog: true,
            waitFor: /^>\s*No, exit/m,
            settleMs: 600,
          },
          {
            label: "after-up",
            keys: ["up"],
            expectedStatus: "blocked",
            expectedDialog: true,
            waitFor: /^>\s*Yes, I trust this folder/m,
            settleMs: 600,
          },
          {
            label: "after-esc",
            keys: ["esc"],
            expectedStatus: "idle",
            expectedDialog: false,
            expectPaneDead: true,
            settleMs: 600,
          },
        ],
        expectedReplay: {
          kind: "nav_key_stability",
          navStepIndices: [0, 1, 2],
        },
      });

      // Shift+Tab permission-mode cycle on an idle session started with the skip flag. No prompt is ever sent.
      specs.push({
        agent: "agy",
        scenario: "mode-cycle-skip-permissions",
        description:
          "Idle Shift+Tab cycle under --dangerously-skip-permissions: no label -> accept-edits -> plan -> no label (session-only --settings workspace trust; zero tokens)",
        captureMode: "safe",
        isolatedConfig: false,
        argv: ["agy", "--settings", '{"trustedWorkspaces":["__CWD__"]}', "--dangerously-skip-permissions"],
        prepareInitial: async ({ sendKeys, capture }) =>
          waitForAgyIdle({ sendKeys, capture, ready: AGY_UNLABELLED_FOOTER_RE }),
        initialExpectedStatus: "idle",
        initialExpectedDialog: false,
        actions: [agyFooterRe("accept-edits"), agyFooterRe("plan"), AGY_UNLABELLED_FOOTER_RE].map((waitFor, index) => ({
          label: `after-shift-tab-${index + 1}`,
          keys: ["shift+tab"],
          expectedStatus: /** @type {const} */ ("idle"),
          expectedDialog: false,
          waitFor,
          settleMs: 600,
        })),
      });

      if (includePrompts) {
        specs.push({
          agent: "agy",
          scenario: "approval-command-nav-deny",
          description:
            "Opt-in LLM-backed shell command approval arrow-navigation & Esc sequence in accept-edits mode: initial (> 1. Yes, run command) -> Down (> 2.) -> Up (> 1.) -> Esc (dialog dismissed; session-only --settings workspace trust; host settings.json untouched)",
          captureMode: "prompts",
          isolatedConfig: false,
          argv: [
            "agy",
            "--model",
            "gemini-4-carbon-low",
            "--mode",
            "accept-edits",
            "--settings",
            '{"trustedWorkspaces":["__CWD__"]}',
          ],
          prepareInitial: async ({ sendText, sendKeys, sleep, capture }) => {
            if ((await waitForAgyIdle({ sendKeys, capture })) === null) return null;
            await sendText("Use the shell tool to run exactly this command and nothing else: touch PASEO_TUI_FIXTURE.txt");
            await sleep(200);
            await sendKeys(["Enter"]);
            return waitForDialog(capture, /requesting permission|yes, run command/i, 90_000);
          },
          initialExpectedStatus: "blocked",
          initialExpectedDialog: true,
          actions: [
            {
              label: "after-down",
              keys: ["down"],
              expectedStatus: "blocked",
              expectedDialog: true,
              waitFor: /^>\s*2\./m,
              settleMs: 600,
            },
            {
              label: "after-up",
              keys: ["up"],
              expectedStatus: "blocked",
              expectedDialog: true,
              waitFor: /^>\s*1\./m,
              settleMs: 600,
            },
            {
              label: "after-esc",
              keys: ["esc"],
              expectedStatus: "idle",
              expectedDialog: false,
              waitNotMatch: /Run this command\?|Requesting permission for:/i,
              waitFor: /^>\s/m,
              waitTimeoutMs: 30_000,
              settleMs: 1200,
            },
          ],
          expectedReplay: {
            kind: "nav_key_stability",
            navStepIndices: [0, 1, 2],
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
 * @param {{ cols: number; rows: number; timeoutMs: number; tmuxBin: string; ansi?: boolean }} opts
 * @returns {Promise<{
 *   screenText: string;
 *   redactions: string[];
 *   paneDead: boolean;
 *   captureArgs: string[];
 *   resolvedArgv: string[];
 * }>}
 */
async function captureScenarioInIsolatedTmux(spec, opts) {
  /** @type {string | null} */
  let tmuxTmpDir = null;
  /** @type {string | null} */
  let cwd = null;
  /** @type {string | null} */
  let configDir = null;
  /** @type {NodeJS.ProcessEnv | null} */
  let env = null;
  let tmuxStarted = false;

  try {
    // Keep TMUX_TMPDIR short under /tmp so macOS's 104-byte Unix socket path limit is never exceeded.
    tmuxTmpDir = await fsp.realpath(await fsp.mkdtemp("/tmp/pmx-tui-"));
    cwd = await fsp.realpath(await fsp.mkdtemp("/tmp/pmx-cwd-"));
    configDir = await fsp.realpath(await fsp.mkdtemp("/tmp/pmx-cfg-"));
    const resolvedCwd = cwd;
    const resolvedConfigDir = configDir;

    /** @type {NodeJS.ProcessEnv} */
    const localEnv = { ...process.env };
    // Never leak the host agent's own session/config wiring (e.g. when capturing from inside Claude Code or Codex).
    for (const key of Object.keys(localEnv)) {
      if (
        /^(?:CLAUDE|CODEX_)/.test(key) ||
        key === "TMUX" ||
        key === "TMUX_PANE" ||
        key === "EDITOR" ||
        key === "VISUAL"
      ) {
        delete localEnv[key];
      }
    }
    Object.assign(localEnv, {
      TMUX_TMPDIR: tmuxTmpDir,
      TERM: "xterm-256color",
      ...(spec.extraEnv ? spec.extraEnv({ cwd: resolvedCwd, configDir: resolvedConfigDir }) : {}),
    });
    env = localEnv;

    const sessionName = "pmxcap";
    const targetPane = `${sessionName}:0.0`;
    const useAnsi = Boolean(opts.ansi || spec.captureAnsi);
    const captureArgs = useAnsi ? ["capture-pane", "-e", "-p", "-t", targetPane] : ["capture-pane", "-p", "-t", targetPane];
    const resolvedArgv = spec.argv.map((arg) =>
      arg.replaceAll("__CONFIG_DIR__", resolvedConfigDir).replaceAll("__CWD__", resolvedCwd),
    );

    /**
     * `-f /dev/null`: the isolated server never reads the user's tmux.conf (e.g. `base-index 1` would move the pane).
     * @param {string[]} args
     */
    const runTmux = (args) =>
      execFileAsync(opts.tmuxBin, ["-f", "/dev/null", ...args], {
        env: localEnv,
        encoding: "utf8",
        timeout: Math.max(opts.timeoutMs, 5000),
        maxBuffer: 4 * 1024 * 1024,
      });

    /**
     * @param {string[]} args
     * @param {string} input
     */
    const runTmuxStdin = (args, input) =>
      new Promise((resolve, reject) => {
        const child = execFile(
          opts.tmuxBin,
          ["-f", "/dev/null", ...args],
          { env: localEnv, encoding: "utf8", timeout: Math.max(opts.timeoutMs, 5000), maxBuffer: 4 * 1024 * 1024 },
          (err, stdout, stderr) => {
            if (err) reject(new Error(`tmux ${args.join(" ")} failed: ${stderr || err.message}`));
            else resolve({ stdout, stderr });
          },
        );
        child.stdin?.end(input);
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

    if (spec.gitInit) {
      await execFileAsync("git", ["init", "-q"], { cwd: resolvedCwd, env: localEnv, timeout: 5000 });
    }
    if (spec.setup) {
      const setupResult = await spec.setup({ cwd: resolvedCwd, configDir: resolvedConfigDir });
      if (setupResult?.extraEnv) {
        Object.assign(localEnv, setupResult.extraEnv);
      }
    }

    tmuxStarted = true;
    // Set remain-on-exit server-wide before the session exists so an agent that exits at once keeps its last screen.
    await runTmux([
      "start-server",
      ";",
      "set-option",
      "-g",
      "remain-on-exit",
      "on",
      ";",
      // A terminal that reports its colours, as an attached one does: Codex then shades instead of drawing rules.
      ...(spec.windowStyle ? ["set-option", "-g", "window-style", spec.windowStyle, ";"] : []),
      "new-session",
      "-d",
      "-s",
      sessionName,
      "-x",
      String(spec.cols ?? opts.cols),
      "-y",
      String(spec.rows ?? opts.rows),
      "-c",
      resolvedCwd,
      "--",
      ...resolvedArgv,
    ]);

    const userInfo = os.userInfo();
    /** @param {string} text */
    const redact = (text) =>
      redactScreenText(text, {
        cwd: resolvedCwd,
        cwdParent: path.dirname(resolvedCwd),
        configDir: resolvedConfigDir,
        home: os.homedir(),
        username: userInfo.username,
        hostname: os.hostname(),
        extraSecrets: spec.secrets ? spec.secrets() : [],
      });

    /** @param {number} ms */
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    /**
     * Poll until the visible (ANSI-stripped) pane matches `pattern`, let it settle, and return the settled frame.
     * @param {RegExp} pattern
     * @param {number} [timeoutMs]
     */
    /**
     * @param {RegExp} pattern
     * @param {number} [timeoutMs]
     */
    const waitFor = async (pattern, timeoutMs = opts.timeoutMs) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await sleep(200);
        if (!pattern.test(stripAnsiEscapes(await capturePane()))) continue;
        await sleep(1200);
        const settled = await capturePane();
        if (pattern.test(stripAnsiEscapes(settled))) return settled;
      }
      return null;
    };

    let rawScreen = await waitStable(opts.timeoutMs);
    if (spec.interact) {
      const interacted = await spec.interact({
        cwd: resolvedCwd,
        configDir: resolvedConfigDir,
        sendKeys: async (keys) => {
          await runTmux(["send-keys", "-t", targetPane, ...keys]);
        },
        sendText: async (text) => {
          await runTmux(["send-keys", "-l", "-t", targetPane, "--", text]);
        },
        pasteText: async (text, bracketed = true) => {
          // Same as the tmux backend's `sendText`: load via stdin (no argv size limit), paste with `-p` or `-r`, delete (`-d`).
          await runTmuxStdin(["load-buffer", "-b", "pmxcap-paste", "-"], text);
          await runTmux([
            "paste-buffer",
            ...(bracketed ? ["-p"] : ["-r"]),
            "-d",
            "-b",
            "pmxcap-paste",
            "-t",
            targetPane,
          ]);
        },
        resizeWindow: async (cols, rows) => {
          await runTmux(["resize-window", "-t", `${sessionName}:0`, "-x", String(cols), "-y", String(rows)]);
        },
        sleep,
        waitStable,
        waitFor,
        capture: capturePane,
      });
      if (interacted === null) {
        const last = stripAnsiEscapes(redact(await capturePane().catch(() => "")).text);
        throw new Error(
          `${spec.agent}/${spec.scenario}: the expected screen never appeared; nothing was written. Last (redacted) screen:\n${last}`,
        );
      }
      rawScreen = interacted;
    }

    const { stdout: deadOut } = await runTmux(["display-message", "-p", "-t", targetPane, "#{pane_dead}"]);
    const paneDead = deadOut.trim() === "1";

    const redacted = redact(rawScreen);

    const sanitizedArgv = resolvedArgv.map((arg) =>
      arg.replaceAll(resolvedConfigDir, "<CONFIG_DIR>").replaceAll(resolvedCwd, "<CWD>"),
    );

    return {
      screenText: redacted.text,
      redactions: redacted.redactions,
      paneDead,
      captureArgs: useAnsi ? ["capture-pane", "-e", "-p"] : ["capture-pane", "-p"],
      resolvedArgv: sanitizedArgv,
    };
  } finally {
    if (tmuxStarted && env) {
      await execFileAsync(opts.tmuxBin, ["kill-server"], { env, timeout: 5000 }).catch(() => undefined);
      // Give child processes inside the killed tmux server a brief moment to release temp config dirs.
      await new Promise((r) => setTimeout(r, 150));
    }
    if (spec.teardown && cwd && configDir) {
      await spec.teardown({ cwd, configDir }).catch((error) => {
        console.error(`[teardown] ${spec.agent}/${spec.scenario}: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    if (tmuxTmpDir) await fsp.rm(tmuxTmpDir, { recursive: true, force: true }).catch(() => undefined);
    if (cwd) await fsp.rm(cwd, { recursive: true, force: true }).catch(() => undefined);
    if (configDir) await fsp.rm(configDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Capture a batch of static scenarios sharing `sessionGroup` inside one isolated temporary tmux server,
 * reusing a single startup / LLM prompt across all scenarios in the group.
 *
 * @param {readonly ScenarioSpec[]} groupSpecs
 * @param {{ cols: number; rows: number; timeoutMs: number; tmuxBin: string; ansi?: boolean; continueOnError?: boolean }} opts
 * @returns {Promise<{
 *   results: Array<{
 *     spec: ScenarioSpec;
 *     screenText: string;
 *     redactions: string[];
 *     paneDead: boolean;
 *     captureArgs: string[];
 *     resolvedArgv: string[];
 *     geometry: { cols: number; rows: number };
 *   }>;
 *   stepErrors: Array<{ spec: ScenarioSpec; message: string }>;
 * }>}
 */
async function captureScenarioGroupInIsolatedTmux(groupSpecs, opts) {
  const lead = groupSpecs[0];
  /** @type {string | null} */
  let tmuxTmpDir = null;
  /** @type {string | null} */
  let cwd = null;
  /** @type {string | null} */
  let configDir = null;
  /** @type {NodeJS.ProcessEnv | null} */
  let env = null;
  let tmuxStarted = false;

  try {
    tmuxTmpDir = await fsp.realpath(await fsp.mkdtemp("/tmp/pmx-tui-"));
    cwd = await fsp.realpath(await fsp.mkdtemp("/tmp/pmx-cwd-"));
    configDir = await fsp.realpath(await fsp.mkdtemp("/tmp/pmx-cfg-"));
    const resolvedCwd = cwd;
    const resolvedConfigDir = configDir;

    /** @type {NodeJS.ProcessEnv} */
    const localEnv = { ...process.env };
    for (const key of Object.keys(localEnv)) {
      if (
        /^(?:CLAUDE|CODEX_)/.test(key) ||
        key === "TMUX" ||
        key === "TMUX_PANE" ||
        key === "EDITOR" ||
        key === "VISUAL"
      ) {
        delete localEnv[key];
      }
    }
    Object.assign(localEnv, {
      TMUX_TMPDIR: tmuxTmpDir,
      TERM: "xterm-256color",
      ...(lead.extraEnv ? lead.extraEnv({ cwd: resolvedCwd, configDir: resolvedConfigDir }) : {}),
    });
    env = localEnv;

    const sessionName = "pmxcap";
    const targetPane = `${sessionName}:0.0`;
    const useAnsi = Boolean(opts.ansi || lead.captureAnsi);
    const captureArgs = useAnsi ? ["capture-pane", "-e", "-p", "-t", targetPane] : ["capture-pane", "-p", "-t", targetPane];
    const resolvedArgv = lead.argv.map((arg) =>
      arg.replaceAll("__CONFIG_DIR__", resolvedConfigDir).replaceAll("__CWD__", resolvedCwd),
    );

    /** @param {string[]} args */
    const runTmux = (args) =>
      execFileAsync(opts.tmuxBin, ["-f", "/dev/null", ...args], {
        env: localEnv,
        encoding: "utf8",
        timeout: Math.max(opts.timeoutMs, 5000),
        maxBuffer: 4 * 1024 * 1024,
      });

    const capturePane = async () => {
      const { stdout } = await runTmux(captureArgs);
      return stdout;
    };

    /** @param {number} ms */
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    const waitStable = async (ms = opts.timeoutMs) => {
      const intervalMs = 250;
      const steps = Math.max(4, Math.ceil(ms / intervalMs));
      let prev = "";
      let stableCount = 0;
      let last = "";
      for (let i = 0; i < steps; i++) {
        await sleep(intervalMs);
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

    /**
     * @param {RegExp} pattern
     * @param {number} [timeoutMs]
     */
    const waitFor = async (pattern, timeoutMs = opts.timeoutMs) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await sleep(200);
        if (!pattern.test(stripAnsiEscapes(await capturePane()))) continue;
        await sleep(1200);
        const settled = await capturePane();
        if (pattern.test(stripAnsiEscapes(settled))) return settled;
      }
      return null;
    };

    if (lead.gitInit) {
      await execFileAsync("git", ["init", "-q"], { cwd: resolvedCwd, env: localEnv, timeout: 5000 });
    }
    if (lead.setup) {
      const setupResult = await lead.setup({ cwd: resolvedCwd, configDir: resolvedConfigDir });
      if (setupResult?.extraEnv) {
        Object.assign(localEnv, setupResult.extraEnv);
      }
    }

    const initialCols = opts.cols;
    const initialRows = opts.rows;
    tmuxStarted = true;
    await runTmux([
      "start-server",
      ";",
      "set-option",
      "-g",
      "remain-on-exit",
      "on",
      ";",
      "new-session",
      "-d",
      "-s",
      sessionName,
      "-x",
      String(initialCols),
      "-y",
      String(initialRows),
      "-c",
      resolvedCwd,
      "--",
      ...resolvedArgv,
    ]);

    const userInfo = os.userInfo();
    /** @param {string} text */
    const redact = (text) =>
      redactScreenText(text, {
        cwd: resolvedCwd,
        cwdParent: path.dirname(resolvedCwd),
        configDir: resolvedConfigDir,
        home: os.homedir(),
        username: userInfo.username,
        hostname: os.hostname(),
        extraSecrets: lead.secrets ? lead.secrets() : [],
      });

    let currentCols = initialCols;
    let currentRows = initialRows;
    /** @type {InteractContext} */
    const ctx = {
      cwd: resolvedCwd,
      configDir: resolvedConfigDir,
      sendKeys: async (keys) => {
        await runTmux(["send-keys", "-t", targetPane, ...keys]);
      },
      sendText: async (text) => {
        await runTmux(["send-keys", "-l", "-t", targetPane, "--", text]);
      },
      pasteText: async (text) => {
        await runTmux(["set-buffer", "-b", "pmxcap-paste", "--", text]);
        await runTmux(["paste-buffer", "-p", "-d", "-b", "pmxcap-paste", "-t", targetPane]);
      },
      resizeWindow: async (cols, rows) => {
        await runTmux(["resize-window", "-t", `${sessionName}:0`, "-x", String(cols), "-y", String(rows)]);
        currentCols = cols;
        currentRows = rows;
      },
      sleep,
      waitStable,
      waitFor,
      capture: capturePane,
    };

    if (lead.prepareSession) {
      const ok = await lead.prepareSession(ctx);
      if (!ok) {
        const last = stripAnsiEscapes(redact(await capturePane().catch(() => "")).text);
        throw new Error(
          `${lead.agent}/${lead.sessionGroup}: session preparation failed; last (redacted) screen:\n${last}`,
        );
      }
    }

    const sanitizedArgv = resolvedArgv.map((arg) =>
      arg.replaceAll(resolvedConfigDir, "<CONFIG_DIR>").replaceAll(resolvedCwd, "<CWD>"),
    );

    const results = [];
    /** @type {Array<{ spec: ScenarioSpec; message: string }>} */
    const stepErrors = [];
    for (const spec of groupSpecs) {
      const rawScreen = spec.interact ? await spec.interact(ctx) : await capturePane();
      if (rawScreen === null) {
        const last = stripAnsiEscapes(redact(await capturePane().catch(() => "")).text);
        const msg = `${spec.agent}/${spec.scenario}: the expected screen never appeared; nothing was written. Last (redacted) screen:\n${last}`;
        if (!opts.continueOnError) throw new Error(msg);
        stepErrors.push({ spec, message: msg });
        continue;
      }
      const { stdout: deadOut } = await runTmux(["display-message", "-p", "-t", targetPane, "#{pane_dead}"]);
      const paneDead = deadOut.trim() === "1";
      const redacted = redact(rawScreen);
      results.push({
        spec,
        screenText: redacted.text,
        redactions: redacted.redactions,
        paneDead,
        captureArgs: useAnsi ? ["capture-pane", "-e", "-p"] : ["capture-pane", "-p"],
        resolvedArgv: sanitizedArgv,
        geometry: { cols: spec.cols ?? currentCols, rows: spec.rows ?? currentRows },
      });
    }

    if (lead.finishSession) {
      await lead.finishSession(ctx).catch(() => undefined);
    }

    return { results, stepErrors };
  } finally {
    if (tmuxStarted && env) {
      await execFileAsync(opts.tmuxBin, ["kill-server"], { env, timeout: 5000 }).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 150));
    }
    if (lead.teardown && cwd && configDir) {
      await lead.teardown({ cwd, configDir }).catch((error) => {
        console.error(`[teardown] ${lead.agent}/${lead.scenario}: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    if (tmuxTmpDir) await fsp.rm(tmuxTmpDir, { recursive: true, force: true }).catch(() => undefined);
    if (cwd) await fsp.rm(cwd, { recursive: true, force: true }).catch(() => undefined);
    if (configDir) await fsp.rm(configDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Capture a multi-step interactive frame sequence in a dedicated isolated temporary tmux server.
 * Records the initial settled frame, then executes each action's canonical plugin key sequence and captures
 * each subsequent settled frame with full redaction and provenance metadata.
 *
 * @param {SequenceSpec} spec
 * @param {{ cols: number; rows: number; timeoutMs: number; tmuxBin: string; ansi?: boolean }} opts
 * @returns {Promise<{
 *   steps: Array<{
 *     index: number;
 *     label: string;
 *     keys: string[] | null;
 *     paste?: string;
 *     tmuxKeys: string[] | null;
 *     screenText: string;
 *     redactions: string[];
 *     expectedStatus: "idle" | "working" | "blocked";
 *     expectedDialog: boolean;
 *     paneDead: boolean;
 *   }>;
 *   redactions: string[];
 *   captureArgs: string[];
 *   resolvedArgv: string[];
 * }>}
 */
async function captureSequenceInIsolatedTmux(spec, opts) {
  /** @type {string | null} */
  let tmuxTmpDir = null;
  /** @type {string | null} */
  let cwd = null;
  /** @type {string | null} */
  let configDir = null;
  /** @type {NodeJS.ProcessEnv | null} */
  let env = null;
  let tmuxStarted = false;

  try {
    tmuxTmpDir = await fsp.realpath(await fsp.mkdtemp("/tmp/pmx-tui-"));
    cwd = await fsp.realpath(await fsp.mkdtemp("/tmp/pmx-cwd-"));
    configDir = await fsp.realpath(await fsp.mkdtemp("/tmp/pmx-cfg-"));
    const resolvedCwd = cwd;
    const resolvedConfigDir = configDir;

    /** @type {NodeJS.ProcessEnv} */
    const localEnv = { ...process.env };
    for (const key of Object.keys(localEnv)) {
      if (
        /^(?:CLAUDE|CODEX_)/.test(key) ||
        key === "TMUX" ||
        key === "TMUX_PANE" ||
        key === "EDITOR" ||
        key === "VISUAL"
      ) {
        delete localEnv[key];
      }
    }
    Object.assign(localEnv, {
      TMUX_TMPDIR: tmuxTmpDir,
      TERM: "xterm-256color",
      ...(spec.extraEnv ? spec.extraEnv({ cwd: resolvedCwd, configDir: resolvedConfigDir }) : {}),
    });
    env = localEnv;

    const sessionName = "pmxcap";
    const targetPane = `${sessionName}:0.0`;
    const useAnsi = Boolean(opts.ansi || spec.captureAnsi);
    const captureArgs = useAnsi ? ["capture-pane", "-e", "-p", "-t", targetPane] : ["capture-pane", "-p", "-t", targetPane];
    const resolvedArgv = spec.argv.map((arg) =>
      arg.replaceAll("__CONFIG_DIR__", resolvedConfigDir).replaceAll("__CWD__", resolvedCwd),
    );

    /** @param {string[]} args */
    const runTmux = (args) =>
      execFileAsync(opts.tmuxBin, ["-f", "/dev/null", ...args], {
        env: localEnv,
        encoding: "utf8",
        timeout: Math.max(opts.timeoutMs, 5000),
        maxBuffer: 4 * 1024 * 1024,
      });

    /**
     * @param {string[]} args
     * @param {string} input
     */
    const runTmuxStdin = (args, input) =>
      new Promise((resolve, reject) => {
        const child = execFile(
          opts.tmuxBin,
          ["-f", "/dev/null", ...args],
          { env: localEnv, encoding: "utf8", timeout: Math.max(opts.timeoutMs, 5000), maxBuffer: 4 * 1024 * 1024 },
          (err, stdout, stderr) => {
            if (err) reject(new Error(`tmux ${args.join(" ")} failed: ${stderr || err.message}`));
            else resolve({ stdout, stderr });
          },
        );
        child.stdin?.end(input);
      });

    const capturePane = async () => {
      const { stdout } = await runTmux(captureArgs);
      return stdout;
    };

    const isPaneDead = async () => {
      const { stdout } = await runTmux(["display-message", "-p", "-t", targetPane, "#{pane_dead}"]);
      return stdout.trim() === "1";
    };

    /** @param {number} ms */
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    /**
     * Poll until the screen satisfies `predicate`, then settle for `settleMs` and capture the settled screen.
     * @param {(plain: string, dead: boolean) => boolean} predicate
     * @param {number} timeoutMs
     * @param {number} settleMs
     * @returns {Promise<{ screen: string; dead: boolean } | null>}
     */
    const waitUntil = async (predicate, timeoutMs, settleMs) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await sleep(150);
        const raw = await capturePane();
        const dead = await isPaneDead();
        if (!predicate(stripAnsiEscapes(raw), dead)) continue;
        if (settleMs > 0) await sleep(settleMs);
        const settled = await capturePane();
        const settledDead = await isPaneDead();
        if (predicate(stripAnsiEscapes(settled), settledDead)) {
          return { screen: settled, dead: settledDead };
        }
      }
      return null;
    };

    if (spec.gitInit) {
      await execFileAsync("git", ["init", "-q"], { cwd: resolvedCwd, env: localEnv, timeout: 5000 });
    }
    if (spec.setup) {
      const setupResult = await spec.setup({ cwd: resolvedCwd, configDir: resolvedConfigDir });
      if (setupResult?.extraEnv) {
        Object.assign(localEnv, setupResult.extraEnv);
      }
    }

    tmuxStarted = true;
    await runTmux([
      "start-server",
      ";",
      "set-option",
      "-g",
      "remain-on-exit",
      "on",
      ";",
      "new-session",
      "-d",
      "-s",
      sessionName,
      "-x",
      String(spec.cols ?? opts.cols),
      "-y",
      String(spec.rows ?? opts.rows),
      "-c",
      resolvedCwd,
      "--",
      ...resolvedArgv,
    ]);

    const userInfo = os.userInfo();
    /** @param {string} text */
    const redact = (text) =>
      redactScreenText(text, {
        cwd: resolvedCwd,
        cwdParent: path.dirname(resolvedCwd),
        configDir: resolvedConfigDir,
        home: os.homedir(),
        username: userInfo.username,
        hostname: os.hostname(),
        extraSecrets: spec.secrets ? spec.secrets() : [],
      });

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
        await sleep(intervalMs);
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

    /**
     * Poll until the visible (ANSI-stripped) pane matches `pattern`, let it settle, and return the settled frame.
     * @param {RegExp} pattern
     * @param {number} [timeoutMs]
     */
    /**
     * @param {RegExp} pattern
     * @param {number} [timeoutMs]
     */
    const waitFor = async (pattern, timeoutMs = opts.timeoutMs) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await sleep(200);
        if (!pattern.test(stripAnsiEscapes(await capturePane()))) continue;
        await sleep(1200);
        const settled = await capturePane();
        if (pattern.test(stripAnsiEscapes(settled))) return settled;
      }
      return null;
    };

    /** @type {{ screen: string; dead: boolean } | null} */
    let initialResult;
    if (spec.prepareInitial) {
      const prepared = await spec.prepareInitial({
        cwd: resolvedCwd,
        configDir: resolvedConfigDir,
        sendKeys: async (keys) => {
          await runTmux(["send-keys", "-t", targetPane, ...keys]);
        },
        sendText: async (text) => {
          await runTmux(["send-keys", "-l", "-t", targetPane, "--", text]);
        },
        pasteText: async (text, bracketed = true) => {
          await runTmuxStdin(["load-buffer", "-b", "pmxcap-paste", "-"], text);
          await runTmux([
            "paste-buffer",
            ...(bracketed ? ["-p"] : ["-r"]),
            "-d",
            "-b",
            "pmxcap-paste",
            "-t",
            targetPane,
          ]);
        },
        resizeWindow: async (cols, rows) => {
          await runTmux(["resize-window", "-t", `${sessionName}:0`, "-x", String(cols), "-y", String(rows)]);
        },
        sleep,
        waitStable,
        waitFor,
        capture: capturePane,
      });
      initialResult = prepared === null ? null : { screen: prepared, dead: await isPaneDead() };
    } else {
      initialResult = await waitUntil(
        (plain) => (spec.initialWaitFor ? spec.initialWaitFor.test(plain) : plain.trim().length > 0),
        opts.timeoutMs,
        1000,
      );
    }
    if (!initialResult) {
      const last = stripAnsiEscapes(redact(await capturePane().catch(() => "")).text);
      throw new Error(
        `${spec.agent}/${spec.scenario}: initial screen never appeared; last (redacted) screen:\n${last}`,
      );
    }

    /** @type {Array<{ index: number; label: string; keys: string[] | null; paste?: string; tmuxKeys: string[] | null; screenText: string; redactions: string[]; expectedStatus: "idle" | "working" | "blocked"; expectedDialog: boolean; paneDead: boolean }>} */
    const steps = [];
    /** @type {Set<string>} */
    const allRedactions = new Set();

    const initialRedacted = redact(initialResult.screen);
    for (const r of initialRedacted.redactions) allRedactions.add(r);
    steps.push({
      index: 0,
      label: "initial",
      keys: null,
      tmuxKeys: null,
      screenText: initialRedacted.text,
      redactions: initialRedacted.redactions,
      expectedStatus: spec.initialExpectedStatus,
      expectedDialog: spec.initialExpectedDialog,
      paneDead: initialResult.dead,
    });

    for (let i = 0; i < spec.actions.length; i++) {
      const action = spec.actions[i];
      const tmuxKeys = action.keys.map(mapPluginKeyToTmux);
      if (action.paste === undefined) {
        await runTmux(["send-keys", "-t", targetPane, "--", ...tmuxKeys]);
      } else {
        // A bracketed paste instead of keys, as Mux delivers an attached image's path.
        await runTmuxStdin(["load-buffer", "-b", "pmxseq", "-"], action.paste.replaceAll("<CWD>", resolvedCwd));
        await runTmux(["paste-buffer", "-p", "-d", "-b", "pmxseq", "-t", targetPane]);
      }

      const nextResult = await waitUntil(
        (plain, dead) => {
          if (action.expectPaneDead && !dead) return false;
          if (action.waitNotMatch?.test(plain)) return false;
          if (action.waitFor && !action.waitFor.test(plain)) return false;
          return true;
        },
        action.waitTimeoutMs ?? opts.timeoutMs,
        action.settleMs ?? 800,
      );
      if (!nextResult) {
        const last = stripAnsiEscapes(redact(await capturePane().catch(() => "")).text);
        throw new Error(
          `${spec.agent}/${spec.scenario} step ${i + 1} (${action.label}): expected screen never appeared after keys ${JSON.stringify(action.keys)}; last (redacted) screen:\n${last}`,
        );
      }

      const redacted = redact(nextResult.screen);
      for (const r of redacted.redactions) allRedactions.add(r);
      steps.push({
        index: i + 1,
        label: action.label,
        keys: [...action.keys],
        ...(action.paste !== undefined ? { paste: action.paste } : {}),
        tmuxKeys,
        screenText: redacted.text,
        redactions: redacted.redactions,
        expectedStatus: action.expectedStatus,
        expectedDialog: action.expectedDialog,
        paneDead: nextResult.dead,
      });
    }

    const sanitizedArgv = resolvedArgv.map((arg) =>
      arg.replaceAll(resolvedConfigDir, "<CONFIG_DIR>").replaceAll(resolvedCwd, "<CWD>"),
    );

    return {
      steps,
      redactions: [...allRedactions].sort(),
      captureArgs: useAnsi ? ["capture-pane", "-e", "-p"] : ["capture-pane", "-p"],
      resolvedArgv: sanitizedArgv,
    };
  } finally {
    if (tmuxStarted && env) {
      await execFileAsync(opts.tmuxBin, ["kill-server"], { env, timeout: 5000 }).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 150));
    }
    if (spec.teardown && cwd && configDir) {
      await spec.teardown({ cwd, configDir }).catch((error) => {
        console.error(`[teardown] ${spec.agent}/${spec.scenario}: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    if (tmuxTmpDir) await fsp.rm(tmuxTmpDir, { recursive: true, force: true }).catch(() => undefined);
    if (cwd) await fsp.rm(cwd, { recursive: true, force: true }).catch(() => undefined);
    if (configDir) await fsp.rm(configDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Run capture into `targetDir` and return the captured manifest.
 * @param {CaptureCliOptions} opts
 * @param {string} targetDir
 */
export async function runCaptureToDir(opts, targetDir) {
  const tmuxVersion = await probeVersion(opts.tmuxBin, ["-V"]);
  if (!tmuxVersion) {
    throw new Error(`tmux binary "${opts.tmuxBin}" not found or failed to execute`);
  }

  /** @type {Record<string, string | null>} */
  const cliVersions = {};
  for (const agent of opts.agents) {
    cliVersions[agent] = await probeVersion(agent, ["--version"]);
  }

  const isolatedOnly = Boolean(opts.isolatedOnly);
  const continueOnError = Boolean(opts.continueOnError);

  const allStaticSpecs = buildScenarioSpecs(opts.agents, opts.includePrompts);
  const allSequenceSpecs = buildSequenceSpecs(opts.agents, opts.includePrompts);
  const wanted = opts.scenarios;
  if (wanted) {
    const unknown = wanted.filter(
      (name) => !allStaticSpecs.some((spec) => spec.scenario === name) && !allSequenceSpecs.some((spec) => spec.scenario === name),
    );
    if (unknown.length > 0) {
      const available = [...new Set([...allStaticSpecs, ...allSequenceSpecs].map((spec) => spec.scenario))].join(", ");
      throw new Error(
        `Unknown scenario(s) for the selected agents: ${unknown.join(", ")} (available: ${available}; prompt scenarios need --include-prompts)`,
      );
    }
  }
  const specs = (
    wanted ? allStaticSpecs.filter((spec) => wanted.includes(spec.scenario)) : allStaticSpecs.filter((spec) => !spec.onlyWhenNamed)
  ).filter((spec) => !isolatedOnly || spec.isolatedConfig !== false);
  const sequenceSpecs = (
    wanted ? allSequenceSpecs.filter((spec) => wanted.includes(spec.scenario)) : allSequenceSpecs
  ).filter((spec) => !isolatedOnly || spec.isolatedConfig !== false);
  /** @type {Array<{ agent: AgentId; scenario: string; screenFile: string; metaFile: string; expectedStatus: string; expectedDialog: boolean; cliVersion: string | null }>} */
  const entries = [];
  /** @type {Array<{ agent: AgentId; scenario: string; metaFile: string; stepCount: number; cliVersion: string | null }>} */
  const sequenceEntries = [];
  /** @type {CaptureError[]} */
  const errors = [];

  await fsp.mkdir(targetDir, { recursive: true });

  /**
   * Persist one captured static scenario screen + provenance metadata.
   * @param {ScenarioSpec} spec
   * @param {{ screenText: string; redactions: string[]; paneDead: boolean; captureArgs: string[]; resolvedArgv: string[]; geometry?: { cols: number; rows: number } }} captured
   * @param {string} cliVersion
   */
  const writeStaticCapture = async (spec, captured, cliVersion) => {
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
      ...(spec.backend ? { backend: spec.backend } : {}),
      ...(spec.auth ? { auth: spec.auth } : {}),
      ...(spec.captureOffsetMs !== undefined ? { captureOffsetMs: spec.captureOffsetMs } : {}),
      cliVersion,
      tmuxVersion,
      geometry: captured.geometry ?? { cols: spec.cols ?? opts.cols, rows: spec.rows ?? opts.rows },
      ...(spec.input ? { input: spec.input } : {}),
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
  };

  /** @type {Set<string>} */
  const handledGroups = new Set();
  for (const spec of specs) {
    const cliVersion = cliVersions[spec.agent];
    if (!cliVersion) {
      const message = `binary "${spec.agent}" not found on PATH`;
      console.error(`[skip] ${spec.agent}/${spec.scenario}: ${message}`);
      if (continueOnError) {
        errors.push({
          agent: spec.agent,
          scenario: spec.scenario,
          kind: "static",
          reason: "cli_missing",
          message,
        });
      }
      continue;
    }
    if (spec.sessionGroup) {
      const groupKey = `${spec.agent}:${spec.sessionGroup}`;
      if (handledGroups.has(groupKey)) continue;
      handledGroups.add(groupKey);
      const groupSpecs = specs.filter((s) => s.agent === spec.agent && s.sessionGroup === spec.sessionGroup);
      try {
        const { results: batch, stepErrors } = await captureScenarioGroupInIsolatedTmux(groupSpecs, {
          cols: opts.cols,
          rows: opts.rows,
          timeoutMs: opts.timeoutMs,
          tmuxBin: opts.tmuxBin,
          ansi: opts.ansi,
          continueOnError,
        });
        for (const item of batch) {
          await writeStaticCapture(item.spec, item, cliVersion);
        }
        for (const stepErr of stepErrors) {
          console.error(`[error] ${stepErr.spec.agent}/${stepErr.spec.scenario}: ${stepErr.message}`);
          errors.push({
            agent: stepErr.spec.agent,
            scenario: stepErr.spec.scenario,
            kind: "static",
            reason: "capture_failed",
            message: stepErr.message,
          });
        }
      } catch (error) {
        if (!continueOnError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        for (const item of groupSpecs) {
          console.error(`[error] ${item.agent}/${item.scenario}: ${message}`);
          errors.push({
            agent: item.agent,
            scenario: item.scenario,
            kind: "static",
            reason: "capture_failed",
            message,
          });
        }
      }
      continue;
    }
    try {
      const captured = await captureScenarioInIsolatedTmux(spec, {
        cols: opts.cols,
        rows: opts.rows,
        timeoutMs: opts.timeoutMs,
        tmuxBin: opts.tmuxBin,
        ansi: opts.ansi,
      });
      await writeStaticCapture(spec, captured, cliVersion);
    } catch (error) {
      if (!continueOnError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[error] ${spec.agent}/${spec.scenario}: ${message}`);
      errors.push({
        agent: spec.agent,
        scenario: spec.scenario,
        kind: "static",
        reason: "capture_failed",
        message,
      });
    }
  }

  for (const spec of sequenceSpecs) {
    const cliVersion = cliVersions[spec.agent];
    if (!cliVersion) {
      const message = `binary "${spec.agent}" not found on PATH`;
      console.error(`[skip] ${spec.agent}/${spec.scenario} (sequence): ${message}`);
      if (continueOnError) {
        errors.push({
          agent: spec.agent,
          scenario: spec.scenario,
          kind: "sequence",
          reason: "cli_missing",
          message,
        });
      }
      continue;
    }
    try {
      const captured = await captureSequenceInIsolatedTmux(spec, {
        cols: opts.cols,
        rows: opts.rows,
        timeoutMs: opts.timeoutMs,
        tmuxBin: opts.tmuxBin,
        ansi: opts.ansi,
      });

      for (const step of captured.steps) {
        if (!step.screenText.trim() && !step.paneDead) {
          throw new Error(`Captured empty screen for ${spec.agent}/${spec.scenario} step ${step.index} (${step.label})`);
        }
      }

      const agentDir = path.join(targetDir, spec.agent);
      await fsp.mkdir(agentDir, { recursive: true });
      const metaFile = `${spec.agent}/${spec.scenario}.meta.json`;
      /** @type {CapturedSequenceStepMeta[]} */
      const stepMetas = [];

      for (const step of captured.steps) {
        const padded = String(step.index).padStart(2, "0");
        const safeLabel = step.label.replace(/[^a-z0-9_-]/gi, "-");
        const screenFile = `${spec.agent}/${spec.scenario}.${padded}-${safeLabel}.screen.txt`;
        const screenSha256 = createHash("sha256").update(step.screenText).digest("hex");
        await fsp.writeFile(path.join(targetDir, screenFile), step.screenText, "utf8");
        stepMetas.push({
          index: step.index,
          label: step.label,
          keys: step.keys,
          ...(step.paste !== undefined ? { paste: step.paste } : {}),
          tmuxKeys: step.tmuxKeys,
          screenFile,
          screenSha256,
          expectedStatus: step.expectedStatus,
          expectedDialog: step.expectedDialog,
          paneDead: step.paneDead,
          redactions: step.redactions,
        });
      }

      const sequenceSha256 = createHash("sha256")
        .update(JSON.stringify(stepMetas.map((s) => ({ label: s.label, keys: s.keys, screenSha256: s.screenSha256 }))))
        .digest("hex");

      const meta = {
        schemaVersion: 1,
        kind: "sequence",
        agent: spec.agent,
        scenario: spec.scenario,
        description: spec.description,
        captureMode: spec.captureMode,
        isolatedConfig: spec.isolatedConfig,
        cliVersion,
        tmuxVersion,
        geometry: { cols: spec.cols ?? opts.cols, rows: spec.rows ?? opts.rows },
        captureArgs: captured.captureArgs,
        argv: captured.resolvedArgv,
        capturedAt: new Date().toISOString(),
        platform: process.platform,
        redactions: captured.redactions,
        sequenceSha256,
        steps: stepMetas,
      };

      await fsp.writeFile(path.join(targetDir, metaFile), `${JSON.stringify(meta, null, 2)}\n`, "utf8");
      sequenceEntries.push({
        agent: spec.agent,
        scenario: spec.scenario,
        metaFile,
        stepCount: stepMetas.length,
        cliVersion,
      });
      console.log(`[captured-sequence] ${spec.agent}/${spec.scenario} (${cliVersion}, ${stepMetas.length} frames)`);
    } catch (error) {
      if (!continueOnError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[error] ${spec.agent}/${spec.scenario} (sequence): ${message}`);
      errors.push({
        agent: spec.agent,
        scenario: spec.scenario,
        kind: "sequence",
        reason: "capture_failed",
        message,
      });
    }
  }

  /** @type {{ schemaVersion: number; tmuxVersion: string; cliVersions: Record<string, string | null>; geometry: { cols: number; rows: number }; includePrompts: boolean; capturedAt: string; fixtures: typeof entries; sequences: typeof sequenceEntries; errors?: CaptureError[] }} */
  let manifest = {
    schemaVersion: 1,
    tmuxVersion,
    cliVersions,
    geometry: { cols: opts.cols, rows: opts.rows },
    includePrompts: opts.includePrompts,
    capturedAt: new Date().toISOString(),
    fixtures: entries,
    sequences: sequenceEntries,
    ...(continueOnError || errors.length > 0 ? { errors } : {}),
  };
  const manifestPath = path.join(targetDir, "manifest.json");
  if (wanted && fs.existsSync(manifestPath)) {
    // Partial (--scenarios) capture: keep every other checked-in entry and the header of the last full capture.
    // Each new fixture's own .meta.json records the CLI and tmux versions it was captured with.
    const existing = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
    /** @param {{ agent: string; scenario: string }} entry */
    const keyOf = (entry) => `${entry.agent}/${entry.scenario}`;
    /**
     * @template {{ agent: string; scenario: string }} T
     * @param {T[] | undefined} prev
     * @param {T[]} next
     * @returns {T[]}
     */
    const mergeByKey = (prev, next) => {
      const fresh = new Map(next.map((entry) => [keyOf(entry), entry]));
      /** @type {T[]} */
      const merged = [];
      for (const entry of prev ?? []) {
        const replacement = fresh.get(keyOf(entry));
        merged.push(replacement ?? entry);
        fresh.delete(keyOf(entry));
      }
      merged.push(...fresh.values());
      return merged;
    };
    manifest = {
      ...existing,
      cliVersions: { ...(existing.cliVersions ?? {}), ...cliVersions },
      includePrompts: Boolean(existing.includePrompts) || opts.includePrompts,
      fixtures: mergeByKey(existing.fixtures, entries),
      sequences: mergeByKey(existing.sequences, sequenceEntries),
      ...(continueOnError || errors.length > 0 ? { errors } : {}),
    };
  }
  await fsp.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return {
    ...manifest,
    fixtures: entries,
    sequences: sequenceEntries,
    ...(continueOnError || errors.length > 0 ? { errors } : {}),
  };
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

    for (const seq of freshManifest.sequences) {
      const checkedInMetaPath = path.join(opts.outDir, seq.metaFile);
      const freshMetaPath = path.join(tmpOut, seq.metaFile);
      if (!fs.existsSync(checkedInMetaPath)) {
        console.error(`[missing] checked-in sequence not found: ${seq.metaFile}`);
        driftCount += 1;
        continue;
      }
      const checkedInMeta = JSON.parse(await fsp.readFile(checkedInMetaPath, "utf8"));
      const freshMeta = JSON.parse(await fsp.readFile(freshMetaPath, "utf8"));
      /** @param {string} rootDir @param {{ steps?: CapturedSequenceStepMeta[] }} meta */
      const loadSteps = async (rootDir, meta) => {
        /** @type {Array<{ label: string; keys: string[] | null; screen: string }>} */
        const out = [];
        for (const step of meta.steps ?? []) {
          const screenPath = path.join(rootDir, step.screenFile);
          const screen = fs.existsSync(screenPath) ? await fsp.readFile(screenPath, "utf8") : "";
          out.push({ label: step.label, keys: step.keys, screen });
        }
        return out;
      };
      const expectedSteps = await loadSteps(opts.outDir, checkedInMeta);
      const actualSteps = await loadSteps(tmpOut, freshMeta);
      const diff = diffFixtureSequences(expectedSteps, actualSteps, { label: `${seq.agent}/${seq.scenario}` });
      if (!diff.normalizedIdentical) {
        console.error(`[drift] ${seq.agent}/${seq.scenario} (${diff.changedSteps} step(s) changed):`);
        console.error(diff.diffText);
        driftCount += 1;
      } else {
        console.log(`[ok] ${seq.agent}/${seq.scenario} (${actualSteps.length} frames) matches checked-in sequence`);
      }
    }

    if (freshManifest.errors && freshManifest.errors.length > 0) {
      for (const err of freshManifest.errors) {
        console.error(`[error] ${err.agent}/${err.scenario} (${err.kind}, ${err.reason}): ${err.message}`);
        driftCount += 1;
      }
    }

    const totalCount = freshManifest.fixtures.length + freshManifest.sequences.length;
    if (driftCount > 0) {
      console.error(`\nTUI fixture drift detected in ${driftCount} scenario(s).`);
      return 1;
    }
    console.log(`\nAll ${totalCount} TUI fixture(s) match checked-in screens.`);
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
