#!/usr/bin/env node
// Nightly / local real-CLI TUI drift & canary orchestrator (issue #192).
//
// Safe by default:
// - NEVER passes `--include-prompts` (zero LLM calls, zero paid tokens, zero secrets).
// - NEVER modifies checked-in fixtures under `plugin/test/fixtures/tui/`.
// - Uses one isolated temporary working directory and always removes it on exit or signal.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = path.resolve(SCRIPT_DIR, "..");
const DEFAULT_BASELINE_DIR = path.join(PLUGIN_DIR, "test", "fixtures", "tui");
const CAPTURE_SCRIPT = path.join(PLUGIN_DIR, "scripts", "capture-tui-fixtures.mjs");
const VITEST_BIN = path.join(PLUGIN_DIR, "node_modules", "vitest", "vitest.mjs");
const DEFAULT_ARTIFACT_NAME = "real-cli-captured-screens";
export const SUPPORTED_AGENTS = /** @type {const} */ (["claude", "codex", "pi", "agy"]);

/**
 * @typedef {"claude" | "codex" | "pi" | "agy"} AgentId
 *
 * @typedef {{
 *   agents: AgentId[];
 *   installMetaPath: string | null;
 *   reportOutPath: string | null;
 *   artifactsDir: string | null;
 *   skipCanary: boolean;
 *   baselineDir: string;
 *   artifactName: string;
 *   help: boolean;
 * }} CheckCliOptions
 *
 * @typedef {{
 *   installStatus: "installed" | "missing" | "install_failed";
 *   version: string | null;
 *   installError?: string;
 * }} NormalizedInstallAgentMeta
 *
 * @typedef {{
 *   agent: string;
 *   version: string | null;
 *   installStatus: string;
 *   installError?: string;
 *   status: string;
 *   canary: { status: string; message?: string };
 *   scenarios: Array<{
 *     scenario: string;
 *     kind: string;
 *     status: string;
 *     failures: string[];
 *     untestedReason?: string;
 *     textDrift?: { changed: boolean; changedLines: number; summary: string };
 *   }>;
 *   summary: { passed: number; failed: number; untested: number; textDriftCount: number };
 * }} SummaryAgentReport
 *
 * @typedef {{
 *   schemaVersion: number;
 *   generatedAt: string;
 *   platform: string;
 *   nodeVersion: string;
 *   tmuxVersion: string;
 *   paseoVersion: string;
 *   artifactName: string;
 *   isolatedOnly: boolean;
 *   pluginLogs?: { status: string; message?: string };
 *   agents: SummaryAgentReport[];
 *   ok: boolean;
 * }} NightlyReportSummary
 */

const USAGE = `Usage: node scripts/nightly-real-cli-check.mjs [options]

Run the real-CLI canary + isolated safe-mode TUI screen capture + parser drift evaluation.
Never passes --include-prompts, never requires API secrets, and never mutates checked-in fixtures.

Options:
  --agents <list>        Comma-separated agents: claude,codex,pi,agy (default: all)
  --install-meta <json>  Optional JSON file recording CLI install status & versions
  --report-out <json>    Output path for RealCliNightlyReport JSON
  --artifacts-dir <dir>  Optional directory to copy redacted captured screens into
  --skip-canary          Skip test:e2e:real-cli canary run (fast local capture+eval)
  --baseline-dir <dir>   Baseline fixtures directory (default: plugin/test/fixtures/tui)
  --artifact-name <name> Artifact name recorded in report (default: ${DEFAULT_ARTIFACT_NAME})
  -h, --help             Show this help message
`;

/**
 * Parse CLI arguments for `nightly-real-cli-check.mjs`.
 * @param {readonly string[]} argv
 * @returns {CheckCliOptions}
 */
export function parseArgs(argv) {
  /** @type {AgentId[]} */
  let agents = [...SUPPORTED_AGENTS];
  /** @type {string | null} */
  let installMetaPath = null;
  /** @type {string | null} */
  let reportOutPath = null;
  /** @type {string | null} */
  let artifactsDir = null;
  let skipCanary = false;
  let baselineDir = DEFAULT_BASELINE_DIR;
  let artifactName = DEFAULT_ARTIFACT_NAME;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--skip-canary") {
      skipCanary = true;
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
    } else if (arg === "--install-meta") {
      const raw = argv[++i];
      if (!raw) throw new Error("--install-meta requires a file path");
      installMetaPath = path.resolve(raw);
    } else if (arg === "--report-out") {
      const raw = argv[++i];
      if (!raw) throw new Error("--report-out requires a file path");
      reportOutPath = path.resolve(raw);
    } else if (arg === "--artifacts-dir") {
      const raw = argv[++i];
      if (!raw) throw new Error("--artifacts-dir requires a directory path");
      artifactsDir = path.resolve(raw);
    } else if (arg === "--baseline-dir") {
      const raw = argv[++i];
      if (!raw) throw new Error("--baseline-dir requires a directory path");
      baselineDir = path.resolve(raw);
    } else if (arg === "--artifact-name") {
      const raw = argv[++i];
      if (!raw) throw new Error("--artifact-name requires a name");
      artifactName = raw.trim();
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    agents,
    installMetaPath,
    reportOutPath,
    artifactsDir,
    skipCanary,
    baselineDir,
    artifactName,
    help,
  };
}

/**
 * Probe a binary's version string (first non-empty line of stdout/stderr), or `null` if unavailable.
 * @param {string} bin
 * @param {readonly string[]} args
 * @returns {Promise<string | null>}
 */
async function probeVersion(bin, args) {
  try {
    const { stdout, stderr } = await execFileAsync(bin, [...args], { timeout: 10_000 });
    const text = (stdout || stderr || "").trim();
    const firstLine = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    return firstLine || null;
  } catch {
    return null;
  }
}

/**
 * Merge optional `--install-meta` JSON (supporting both top-level `{ claude: {...} }` and nested
 * `{ agents: { claude: {...} } }`) with live local CLI version probes.
 *
 * @param {readonly AgentId[]} agents
 * @param {Record<string, unknown> | null} rawInstallMeta
 * @param {Record<string, string | null>} probedVersions
 * @returns {Record<AgentId, NormalizedInstallAgentMeta>}
 */
export function mergeInstallMeta(agents, rawInstallMeta, probedVersions) {
  /** @type {Record<string, NormalizedInstallAgentMeta>} */
  const out = {};
  const nestedAgents =
    rawInstallMeta && typeof rawInstallMeta.agents === "object" && rawInstallMeta.agents !== null
      ? /** @type {Record<string, unknown>} */ (rawInstallMeta.agents)
      : null;

  for (const agent of agents) {
    const rawEntry =
      (nestedAgents && typeof nestedAgents[agent] === "object" && nestedAgents[agent] !== null
        ? /** @type {Record<string, unknown>} */ (nestedAgents[agent])
        : null) ??
      (rawInstallMeta && typeof rawInstallMeta[agent] === "object" && rawInstallMeta[agent] !== null
        ? /** @type {Record<string, unknown>} */ (rawInstallMeta[agent])
        : null);

    const rawStatus =
      typeof rawEntry?.installStatus === "string"
        ? rawEntry.installStatus
        : typeof rawEntry?.status === "string"
          ? rawEntry.status
          : null;
    const rawVersion = typeof rawEntry?.version === "string" && rawEntry.version.trim() ? rawEntry.version.trim() : null;
    const rawError =
      typeof rawEntry?.installError === "string" && rawEntry.installError.trim()
        ? rawEntry.installError.trim()
        : typeof rawEntry?.error === "string" && rawEntry.error.trim()
          ? rawEntry.error.trim()
          : undefined;
    const probed = probedVersions[agent] ?? null;

    if (rawStatus === "install_failed") {
      out[agent] = {
        installStatus: "install_failed",
        version: rawVersion ?? probed,
        ...(rawError ? { installError: rawError } : {}),
      };
    } else if (rawStatus === "missing") {
      out[agent] = {
        installStatus: "missing",
        version: null,
        ...(rawError ? { installError: rawError } : {}),
      };
    } else if (rawStatus === "installed") {
      const resolvedVersion = probed ?? rawVersion;
      out[agent] = {
        installStatus: resolvedVersion ? "installed" : "missing",
        version: resolvedVersion,
        ...(resolvedVersion ? {} : { installError: rawError ?? `CLI "${agent}" reported installed but binary not found` }),
      };
    } else {
      const resolvedVersion = probed ?? rawVersion;
      out[agent] = {
        installStatus: resolvedVersion ? "installed" : "missing",
        version: resolvedVersion,
        ...(rawError ? { installError: rawError } : {}),
      };
    }
  }
  return /** @type {Record<AgentId, NormalizedInstallAgentMeta>} */ (out);
}

/**
 * Format a concise human-readable stdout summary table from a `RealCliNightlyReport`.
 * @param {NightlyReportSummary} report
 * @returns {string}
 */
export function formatSummaryTable(report) {
  /** @type {string[]} */
  const lines = [
    "",
    `Real-CLI TUI Drift Check (${report.platform}, Node ${report.nodeVersion}, ${report.tmuxVersion}, paseo ${report.paseoVersion})`,
    `Overall: ${report.ok ? "PASS" : "FAIL/UNTESTED"} | Plugin logs: ${report.pluginLogs?.status ?? "untested"}`,
    "",
    "Agent   | Status   | Canary   | Pass/Fail/Untested | Text Diffs | Version",
    "--------|----------|----------|--------------------|------------|--------",
  ];
  for (const agent of report.agents) {
    const counts = `${agent.summary.passed}/${agent.summary.failed}/${agent.summary.untested}`;
    const row = [
      agent.agent.padEnd(7),
      agent.status.toUpperCase().padEnd(8),
      agent.canary.status.toUpperCase().padEnd(8),
      counts.padEnd(18),
      String(agent.summary.textDriftCount).padEnd(10),
      agent.version ?? `(${agent.installStatus})`,
    ].join(" | ");
    lines.push(row);
  }
  for (const agent of report.agents) {
    const failing = agent.scenarios.filter((s) => s.status === "fail");
    if (failing.length > 0) {
      lines.push("");
      lines.push(`[FAIL] ${agent.agent}:`);
      for (const s of failing) {
        lines.push(`  - ${s.scenario} (${s.kind}): ${s.failures.join("; ")}`);
      }
    }
    const untested = agent.scenarios.filter((s) => s.status === "untested");
    if (untested.length > 0) {
      lines.push("");
      lines.push(`[UNTESTED] ${agent.agent}: ${untested.length} scenario(s) (${untested[0]?.untestedReason ?? "not captured"})`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * Run a child process, streaming stdout/stderr to the parent and returning its exit code without throwing.
 * @param {string} command
 * @param {readonly string[]} args
 * @param {{ cwd: string; env: NodeJS.ProcessEnv; onChild?: (child: import("node:child_process").ChildProcess | null) => void }} opts
 * @returns {Promise<{ code: number; signal: NodeJS.Signals | null }>}
 */
function runStep(command, args, opts) {
  return new Promise((resolve) => {
    const child = spawn(command, [...args], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: "inherit",
    });
    opts.onChild?.(child);
    child.once("error", (error) => {
      opts.onChild?.(null);
      console.error(`[nightly-real-cli-check] failed to spawn ${command}: ${error.message}`);
      resolve({ code: 1, signal: null });
    });
    child.once("close", (code, signal) => {
      opts.onChild?.(null);
      resolve({ code: code ?? 1, signal });
    });
  });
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

  const tmpRoot = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "pmx-nightly-real-cli-")));
  /** @type {import("node:child_process").ChildProcess | null} */
  let activeChild = null;
  let cleaningUp = false;

  /** @param {NodeJS.Signals} signal */
  const handleSignal = (signal) => {
    if (cleaningUp) return;
    cleaningUp = true;
    try {
      activeChild?.kill("SIGTERM");
    } catch {
      // Ignore already-exited child.
    }
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup on signal.
    }
    process.exit(signal === "SIGINT" ? 130 : 143);
  };

  process.once("SIGINT", handleSignal);
  process.once("SIGTERM", handleSignal);

  try {
    const capturedDir = path.join(tmpRoot, "captured");
    const canaryJsonPath = path.join(tmpRoot, "canary.json");
    const evalMetaPath = path.join(tmpRoot, "eval-meta.json");
    const effectiveReportOut = opts.reportOutPath ?? path.join(tmpRoot, "real-cli-report.json");

    // 1. Read optional --install-meta JSON.
    /** @type {Record<string, unknown> | null} */
    let rawInstallMeta = null;
    if (opts.installMetaPath && fs.existsSync(opts.installMetaPath)) {
      try {
        rawInstallMeta = JSON.parse(await fsp.readFile(opts.installMetaPath, "utf8"));
      } catch (error) {
        console.error(
          `[nightly-real-cli-check] warning: failed to parse --install-meta ${opts.installMetaPath}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    // 2. Probe local tool & CLI versions.
    const tmuxVersion = (await probeVersion("tmux", ["-V"])) ?? "unknown";
    const paseoVersion = (await probeVersion("paseo", ["--version"])) ?? "unknown";
    /** @type {Record<string, string | null>} */
    const probedVersions = {};
    for (const agent of opts.agents) {
      probedVersions[agent] = await probeVersion(agent, ["--version"]);
    }

    const mergedAgents = mergeInstallMeta(opts.agents, rawInstallMeta, probedVersions);
    const evalMeta = {
      agents: mergedAgents,
      requestedAgents: opts.agents,
      paseoVersion,
      tmuxVersion,
      artifactName: opts.artifactName,
      isolatedOnly: true,
      skipCanary: opts.skipCanary,
    };
    await fsp.writeFile(evalMetaPath, `${JSON.stringify(evalMeta, null, 2)}\n`, "utf8");

    // 3. Run real-CLI canary E2E suite (unless --skip-canary).
    if (!opts.skipCanary) {
      console.log("[nightly-real-cli-check] Running real-CLI canary suite...");
      const canaryRes = await runStep(
        process.execPath,
        [
          VITEST_BIN,
          "run",
          "-c",
          "vitest.e2e-real-cli.config.ts",
          "--reporter=json",
          `--outputFile=${canaryJsonPath}`,
        ],
        {
          cwd: PLUGIN_DIR,
          env: {
            ...process.env,
            PASEO_MUX_REAL_CLI_SKIP_TEXT_DIFF: "1",
            PASEO_MUX_E2E_REQUIRED: "1",
          },
          onChild: (child) => {
            activeChild = child;
          },
        },
      );
      console.log(`[nightly-real-cli-check] Canary suite finished (exit=${canaryRes.code}).`);
    }

    // 4. Capture isolated safe-mode TUI fixtures into tmpRoot/captured (never --include-prompts).
    const agentsToCapture = opts.agents.filter((agent) => mergedAgents[agent].installStatus === "installed");
    if (agentsToCapture.length > 0) {
      console.log(`[nightly-real-cli-check] Capturing isolated safe-mode TUI screens (${agentsToCapture.join(",")})...`);
      const captureRes = await runStep(
        process.execPath,
        [
          CAPTURE_SCRIPT,
          "--out",
          capturedDir,
          "--agents",
          agentsToCapture.join(","),
          "--isolated-only",
          "--continue-on-error",
        ],
        {
          cwd: PLUGIN_DIR,
          env: { ...process.env },
          onChild: (child) => {
            activeChild = child;
          },
        },
      );
      console.log(`[nightly-real-cli-check] Capture finished (exit=${captureRes.code}).`);
    } else {
      console.log("[nightly-real-cli-check] Skipping capture: no requested agent CLIs are installed.");
    }

    // 5. Copy already-redacted captured screens to --artifacts-dir if requested.
    if (opts.artifactsDir && fs.existsSync(capturedDir)) {
      await fsp.rm(opts.artifactsDir, { recursive: true, force: true });
      await fsp.mkdir(opts.artifactsDir, { recursive: true });
      await fsp.cp(capturedDir, opts.artifactsDir, { recursive: true });
    }

    // 6. Run parser evaluation via Vitest and produce RealCliNightlyReport JSON.
    console.log("[nightly-real-cli-check] Evaluating captured TUI screens against plugin parsers...");
    /** @type {NodeJS.ProcessEnv} */
    const evalEnv = {
      ...process.env,
      PASEO_MUX_EVAL_CAPTURED_DIR: capturedDir,
      PASEO_MUX_EVAL_BASELINE_DIR: opts.baselineDir,
      PASEO_MUX_EVAL_META_JSON: evalMetaPath,
      PASEO_MUX_EVAL_REPORT_OUT: effectiveReportOut,
    };
    if (!opts.skipCanary && fs.existsSync(canaryJsonPath)) {
      evalEnv.PASEO_MUX_EVAL_CANARY_JSON = canaryJsonPath;
    }

    const evalRes = await runStep(
      process.execPath,
      [VITEST_BIN, "run", "-c", "vitest.nightly-real-cli-eval.config.ts"],
      {
        cwd: PLUGIN_DIR,
        env: evalEnv,
        onChild: (child) => {
          activeChild = child;
        },
      },
    );
    if (evalRes.code !== 0 || !fs.existsSync(effectiveReportOut)) {
      console.error(
        `[nightly-real-cli-check] Evaluation runner failed (exit=${evalRes.code}, reportExists=${fs.existsSync(effectiveReportOut)})`,
      );
      return 1;
    }

    const report = /** @type {NightlyReportSummary} */ (
      JSON.parse(await fsp.readFile(effectiveReportOut, "utf8"))
    );
    console.log(formatSummaryTable(report));
    return report.ok ? 0 : 1;
  } finally {
    process.removeListener("SIGINT", handleSignal);
    process.removeListener("SIGTERM", handleSignal);
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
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
