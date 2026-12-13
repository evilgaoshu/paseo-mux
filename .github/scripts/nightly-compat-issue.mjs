#!/usr/bin/env node
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const ISSUE_MARKER = "<!-- paseo-mux-nightly-compat -->";
export const ISSUE_TITLE = "[Nightly Compat] Upstream @getpaseo/cli / Node compatibility alert";
export const EXPECTED_SUITES = /** @type {const} */ ([
  "typecheck",
  "test",
  "tmux-smoke",
  "herdr-core-smoke",
  "rex-smoke",
  "e2e-daemon",
  "e2e-frontend",
]);
export const EXPECTED_REAL_CLI_AGENTS = /** @type {const} */ (["claude", "codex", "pi", "agy"]);

const MAX_ISSUE_BODY_CHARS = 60_000;
const MAX_DRIFT_SNIPPET_LINES = 12;
const MAX_DRIFT_SNIPPET_CHARS = 800;

/**
 * @typedef {{
 *   matrixNode: string;
 *   nodeVersion: string;
 *   paseoVersion: string;
 *   herdrCoreVersion: string;
 *   setup: string;
 *   steps: Record<string, string>;
 *   ok: boolean;
 *   missing?: boolean;
 *   error?: string;
 * }} MatrixCompatReport
 */

/**
 * @typedef {{
 *   changed: boolean;
 *   changedLines: number;
 *   summary: string;
 * }} RealCliTextDrift
 */

/**
 * @typedef {{
 *   scenario: string;
 *   kind: "static" | "sequence";
 *   status: "pass" | "fail" | "untested";
 *   failures: string[];
 *   untestedReason?: string;
 *   textDrift?: RealCliTextDrift;
 * }} RealCliScenarioResult
 */

/**
 * @typedef {{
 *   status: "pass" | "fail" | "untested";
 *   message?: string;
 * }} RealCliCanaryResult
 */

/**
 * @typedef {{
 *   agent: string;
 *   version: string | null;
 *   installStatus: "installed" | "missing" | "install_failed";
 *   installError?: string;
 *   status: "pass" | "fail" | "untested";
 *   canary: RealCliCanaryResult;
 *   scenarios: RealCliScenarioResult[];
 *   summary: { passed: number; failed: number; untested: number; textDriftCount: number };
 * }} RealCliAgentReport
 */

/**
 * @typedef {{
 *   schemaVersion: number;
 *   generatedAt: string;
 *   platform: string;
 *   nodeVersion: string;
 *   tmuxVersion: string;
 *   paseoVersion: string;
 *   artifactName: string;
 *   isolatedOnly: boolean;
 *   pluginLogs?: { status: "pass" | "fail" | "untested"; message?: string };
 *   agents: RealCliAgentReport[];
 *   ok: boolean;
 *   missing?: boolean;
 *   error?: string;
 * }} RealCliNightlyReport
 */

/**
 * @typedef {{
 *   number: number;
 *   title: string;
 *   body?: string | null;
 *   html_url?: string;
 *   pull_request?: unknown;
 * }} GitHubIssue
 */

/**
 * @param {string} value
 * @returns {string}
 */
function sanitizeCell(value) {
  return String(value).replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim() || "—";
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareMatrixNode(a, b) {
  const numA = Number(a);
  const numB = Number(b);
  if (Number.isFinite(numA) && Number.isFinite(numB) && numA !== numB) {
    return numA - numB;
  }
  return a.localeCompare(b);
}

/**
 * Evaluates whether a single matrix leg report is completely passing.
 * Missing reports, setup failures, missing expected suites, or any non-success suite outcome
 * are all treated as failure so partial runs never produce a false green.
 *
 * @param {MatrixCompatReport} report
 * @returns {boolean}
 */
export function isReportPassing(report) {
  if (report.missing || report.error) return false;
  if (report.setup !== "success") return false;
  if (report.ok === false) return false;
  for (const suite of EXPECTED_SUITES) {
    if (report.steps[suite] !== "success") return false;
  }
  for (const outcome of Object.values(report.steps)) {
    if (outcome !== "success") return false;
  }
  return true;
}

/**
 * Normalizes a parsed JSON object into a MatrixCompatReport.
 *
 * @param {unknown} raw
 * @param {string} fallbackNode
 * @returns {MatrixCompatReport}
 */
export function normalizeReport(raw, fallbackNode) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      matrixNode: fallbackNode,
      nodeVersion: "unknown",
      paseoVersion: "unknown",
      herdrCoreVersion: "unknown",
      setup: "invalid",
      steps: {},
      ok: false,
      error: "Report payload is not a JSON object",
    };
  }

  const obj = /** @type {Record<string, unknown>} */ (raw);
  const matrixNode =
    typeof obj.matrixNode === "string" || typeof obj.matrixNode === "number"
      ? String(obj.matrixNode).trim() || fallbackNode
      : fallbackNode;

  /** @type {Record<string, string>} */
  const steps = {};
  if (obj.steps && typeof obj.steps === "object" && !Array.isArray(obj.steps)) {
    for (const [key, val] of Object.entries(/** @type {Record<string, unknown>} */ (obj.steps))) {
      if (typeof val === "string" && val.trim()) {
        steps[key] = val.trim();
      } else {
        steps[key] = "unknown";
      }
    }
  }

  /** @type {MatrixCompatReport} */
  const report = {
    matrixNode,
    nodeVersion: typeof obj.nodeVersion === "string" && obj.nodeVersion.trim() ? obj.nodeVersion.trim() : "unknown",
    paseoVersion: typeof obj.paseoVersion === "string" && obj.paseoVersion.trim() ? obj.paseoVersion.trim() : "unknown",
    herdrCoreVersion:
      typeof obj.herdrCoreVersion === "string" && obj.herdrCoreVersion.trim() ? obj.herdrCoreVersion.trim() : "unknown",
    setup: typeof obj.setup === "string" && obj.setup.trim() ? obj.setup.trim() : "unknown",
    steps,
    ok: obj.ok !== false,
    ...(typeof obj.error === "string" && obj.error.trim() ? { error: obj.error.trim() } : {}),
  };

  report.ok = isReportPassing(report);
  return report;
}

/**
 * Recursively collects all `.json` file paths inside a directory.
 *
 * @param {string} dir
 * @returns {Promise<string[]>}
 */
async function collectJsonFiles(dir) {
  /** @type {string[]} */
  const files = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    const code = /** @type {{ code?: string }} */ (err)?.code;
    if (code === "ENOENT") return files;
    throw err;
  }

  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectJsonFiles(fullPath)));
    } else if (entry.isFile() && /^compat-report-node-.+\.json$/.test(entry.name)) {
      files.push(fullPath);
    }
  }
  return files;
}

/**
 * Loads per-matrix JSON reports from `reportsDir` and fills in synthetic failure records
 * for any missing expected matrix legs.
 *
 * @param {string} reportsDir
 * @param {readonly string[]} expectedNodes
 * @returns {Promise<MatrixCompatReport[]>}
 */
export async function loadMatrixReports(reportsDir, expectedNodes = ["24", "26"]) {
  const jsonFiles = (await collectJsonFiles(reportsDir)).sort();
  /** @type {Map<string, MatrixCompatReport>} */
  const byNode = new Map();

  for (const filePath of jsonFiles) {
    const match = filePath.match(/compat-report-node-([^/\\]+)\.json$/);
    const fallbackNode = match ? match[1] : filePath;
    try {
      const content = await readFile(filePath, "utf8");
      const parsed = JSON.parse(content);
      const report = normalizeReport(parsed, fallbackNode);
      byNode.set(report.matrixNode, report);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      byNode.set(fallbackNode, {
        matrixNode: fallbackNode,
        nodeVersion: "unknown",
        paseoVersion: "unknown",
        herdrCoreVersion: "unknown",
        setup: "invalid",
        steps: {},
        ok: false,
        error: `Failed to parse report JSON: ${message}`,
      });
    }
  }

  for (const node of expectedNodes) {
    const normalizedNode = String(node).trim();
    if (!normalizedNode) continue;
    if (!byNode.has(normalizedNode)) {
      byNode.set(normalizedNode, {
        matrixNode: normalizedNode,
        nodeVersion: "missing",
        paseoVersion: "missing",
        herdrCoreVersion: "missing",
        setup: "missing",
        steps: {},
        ok: false,
        missing: true,
        error: "No compatibility report artifact was uploaded for this matrix leg",
      });
    }
  }

  return [...byNode.values()].sort((a, b) => compareMatrixNode(a.matrixNode, b.matrixNode));
}

/**
 * @param {unknown} val
 * @returns {"pass" | "fail" | "untested"}
 */
function normalizeTriStatus(val) {
  if (val === "pass" || val === "fail" || val === "untested") return val;
  return "untested";
}

/**
 * @param {unknown} val
 * @returns {"installed" | "missing" | "install_failed"}
 */
function normalizeInstallStatus(val) {
  if (val === "installed" || val === "missing" || val === "install_failed") return val;
  return "missing";
}

/**
 * @param {string} agent
 * @param {string} reason
 * @returns {RealCliAgentReport}
 */
function makeSyntheticUntestedAgent(agent, reason) {
  return {
    agent,
    version: null,
    installStatus: "missing",
    installError: reason,
    status: "untested",
    canary: { status: "untested", message: reason },
    scenarios: [],
    summary: { passed: 0, failed: 0, untested: 0, textDriftCount: 0 },
  };
}

/**
 * @param {readonly string[]} expectedAgents
 * @param {string} error
 * @param {boolean} missing
 * @returns {RealCliNightlyReport}
 */
function makeSyntheticFailedRealCliReport(expectedAgents, error, missing) {
  const agents = expectedAgents
    .map((a) => String(a).trim())
    .filter(Boolean)
    .map((agent) => makeSyntheticUntestedAgent(agent, error));
  return {
    schemaVersion: 1,
    generatedAt: missing ? "missing" : "unknown",
    platform: "unknown",
    nodeVersion: "unknown",
    tmuxVersion: "unknown",
    paseoVersion: "unknown",
    artifactName: "real-cli-captured-screens",
    isolatedOnly: true,
    agents,
    ok: false,
    ...(missing ? { missing: true } : {}),
    error,
  };
}

/**
 * Evaluates whether a real-CLI TUI drift & canary report is completely passing.
 * Missing reports, errors, failed/untested plugin logs, empty agents, or any agent
 * with a non-pass status fail closed. Informational text/layout diffs (`textDriftCount > 0`)
 * with `status === "pass"` are explicitly passing.
 *
 * @param {RealCliNightlyReport} report
 * @returns {boolean}
 */
export function isRealCliReportPassing(report) {
  if (!report || typeof report !== "object") return false;
  if (report.missing || report.error) return false;
  if (report.ok === false) return false;
  if (report.pluginLogs?.status === "fail" || report.pluginLogs?.status === "untested") {
    return false;
  }
  if (!Array.isArray(report.agents) || report.agents.length === 0) return false;
  for (const agent of report.agents) {
    if (agent.status !== "pass") return false;
    if (agent.installStatus !== "installed") return false;
    if (agent.canary?.status !== "pass") return false;
    if (!Array.isArray(agent.scenarios)) return false;
    for (const scenario of agent.scenarios) {
      if (scenario.status !== "pass") return false;
    }
  }
  return true;
}

/**
 * Normalizes a parsed JSON payload into a fail-closed `RealCliNightlyReport`,
 * synthesizing `untested` rows for any expected agent absent from `agents`.
 *
 * @param {unknown} raw
 * @param {readonly string[]} expectedAgents
 * @returns {RealCliNightlyReport}
 */
export function normalizeRealCliReport(raw, expectedAgents = EXPECTED_REAL_CLI_AGENTS) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return makeSyntheticFailedRealCliReport(
      expectedAgents,
      "Real-CLI report payload is not a JSON object",
      false,
    );
  }

  const obj = /** @type {Record<string, unknown>} */ (raw);
  /** @type {Map<string, RealCliAgentReport>} */
  const byAgent = new Map();

  if (Array.isArray(obj.agents)) {
    for (const rawAgent of obj.agents) {
      if (!rawAgent || typeof rawAgent !== "object" || Array.isArray(rawAgent)) continue;
      const item = /** @type {Record<string, unknown>} */ (rawAgent);
      const agentName = typeof item.agent === "string" ? item.agent.trim() : "";
      if (!agentName) continue;

      const version = typeof item.version === "string" && item.version.trim() ? item.version.trim() : null;
      const installStatus = normalizeInstallStatus(item.installStatus);
      const installError =
        typeof item.installError === "string" && item.installError.trim() ? item.installError.trim() : undefined;

      const rawCanary =
        item.canary && typeof item.canary === "object" && !Array.isArray(item.canary)
          ? /** @type {Record<string, unknown>} */ (item.canary)
          : {};
      /** @type {RealCliCanaryResult} */
      const canary = {
        status: normalizeTriStatus(rawCanary.status),
        ...(typeof rawCanary.message === "string" && rawCanary.message.trim()
          ? { message: rawCanary.message.trim() }
          : {}),
      };

      /** @type {RealCliScenarioResult[]} */
      const scenarios = [];
      if (Array.isArray(item.scenarios)) {
        for (const rawScenario of item.scenarios) {
          if (!rawScenario || typeof rawScenario !== "object" || Array.isArray(rawScenario)) continue;
          const sc = /** @type {Record<string, unknown>} */ (rawScenario);
          const scenarioName =
            typeof sc.scenario === "string" && sc.scenario.trim() ? sc.scenario.trim() : "unknown";
          const kind = sc.kind === "sequence" ? "sequence" : "static";
          const status = normalizeTriStatus(sc.status);
          const failures = Array.isArray(sc.failures)
            ? sc.failures.map((f) => String(f).trim()).filter(Boolean)
            : [];
          const untestedReason =
            typeof sc.untestedReason === "string" && sc.untestedReason.trim()
              ? sc.untestedReason.trim()
              : undefined;

          /** @type {RealCliTextDrift | undefined} */
          let textDrift;
          if (sc.textDrift && typeof sc.textDrift === "object" && !Array.isArray(sc.textDrift)) {
            const td = /** @type {Record<string, unknown>} */ (sc.textDrift);
            if (typeof td.changed === "boolean") {
              const changedLinesNum = Number(td.changedLines);
              textDrift = {
                changed: td.changed,
                changedLines: Number.isFinite(changedLinesNum) && changedLinesNum >= 0 ? changedLinesNum : 0,
                summary: typeof td.summary === "string" ? td.summary : "",
              };
            }
          }

          scenarios.push({
            scenario: scenarioName,
            kind,
            status,
            failures,
            ...(untestedReason ? { untestedReason } : {}),
            ...(textDrift ? { textDrift } : {}),
          });
        }
      }

      const rawSummary =
        item.summary && typeof item.summary === "object" && !Array.isArray(item.summary)
          ? /** @type {Record<string, unknown>} */ (item.summary)
          : null;
      const toCount = (/** @type {unknown} */ v) => {
        const n = Number(v);
        return Number.isFinite(n) && n >= 0 ? n : 0;
      };
      const summary =
        scenarios.length > 0
          ? {
              passed: scenarios.filter((s) => s.status === "pass").length,
              failed: scenarios.filter((s) => s.status === "fail").length,
              untested: scenarios.filter((s) => s.status === "untested").length,
              textDriftCount: scenarios.filter((s) => s.textDrift?.changed === true).length,
            }
          : {
              passed: toCount(rawSummary?.passed),
              failed: toCount(rawSummary?.failed),
              untested: toCount(rawSummary?.untested),
              textDriftCount: toCount(rawSummary?.textDriftCount),
            };

      const rawStatus = normalizeTriStatus(item.status);
      /** @type {"pass" | "fail" | "untested"} */
      let status;
      if (rawStatus === "fail" || canary.status === "fail" || scenarios.some((s) => s.status === "fail")) {
        status = "fail";
      } else if (
        rawStatus === "untested" ||
        installStatus !== "installed" ||
        canary.status === "untested" ||
        scenarios.some((s) => s.status === "untested")
      ) {
        status = "untested";
      } else {
        status = "pass";
      }

      byAgent.set(agentName, {
        agent: agentName,
        version,
        installStatus,
        ...(installError ? { installError } : {}),
        status,
        canary,
        scenarios,
        summary,
      });
    }
  }

  /** @type {RealCliAgentReport[]} */
  const orderedAgents = [];
  /** @type {Set<string>} */
  const seen = new Set();

  for (const expected of expectedAgents) {
    const normalized = String(expected).trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    orderedAgents.push(
      byAgent.get(normalized) ??
        makeSyntheticUntestedAgent(normalized, "Agent was omitted from real-cli-report.json"),
    );
  }

  const extras = [...byAgent.keys()].filter((name) => !seen.has(name)).sort((a, b) => a.localeCompare(b));
  for (const extra of extras) {
    const reportEntry = byAgent.get(extra);
    if (reportEntry) orderedAgents.push(reportEntry);
  }

  /** @type {{ status: "pass" | "fail" | "untested"; message?: string } | undefined} */
  let pluginLogs;
  if (obj.pluginLogs && typeof obj.pluginLogs === "object" && !Array.isArray(obj.pluginLogs)) {
    const pl = /** @type {Record<string, unknown>} */ (obj.pluginLogs);
    pluginLogs = {
      status: normalizeTriStatus(pl.status),
      ...(typeof pl.message === "string" && pl.message.trim() ? { message: pl.message.trim() } : {}),
    };
  }

  const schemaVersionNum = Number(obj.schemaVersion);
  /** @type {RealCliNightlyReport} */
  const report = {
    schemaVersion: Number.isFinite(schemaVersionNum) && schemaVersionNum > 0 ? schemaVersionNum : 1,
    generatedAt:
      typeof obj.generatedAt === "string" && obj.generatedAt.trim() ? obj.generatedAt.trim() : "unknown",
    platform: typeof obj.platform === "string" && obj.platform.trim() ? obj.platform.trim() : "unknown",
    nodeVersion:
      typeof obj.nodeVersion === "string" && obj.nodeVersion.trim() ? obj.nodeVersion.trim() : "unknown",
    tmuxVersion:
      typeof obj.tmuxVersion === "string" && obj.tmuxVersion.trim() ? obj.tmuxVersion.trim() : "unknown",
    paseoVersion:
      typeof obj.paseoVersion === "string" && obj.paseoVersion.trim() ? obj.paseoVersion.trim() : "unknown",
    artifactName:
      typeof obj.artifactName === "string" && obj.artifactName.trim()
        ? obj.artifactName.trim()
        : "real-cli-captured-screens",
    isolatedOnly: typeof obj.isolatedOnly === "boolean" ? obj.isolatedOnly : true,
    ...(pluginLogs ? { pluginLogs } : {}),
    agents: orderedAgents,
    ok: obj.ok !== false,
    ...(obj.missing === true ? { missing: true } : {}),
    ...(typeof obj.error === "string" && obj.error.trim() ? { error: obj.error.trim() } : {}),
  };

  report.ok = isRealCliReportPassing(report);
  return report;
}

/**
 * Loads and normalizes `real-cli-report.json`, returning a synthetic fail-closed
 * report when the file is missing or malformed.
 *
 * @param {string} reportPath
 * @param {readonly string[]} expectedAgents
 * @returns {Promise<RealCliNightlyReport>}
 */
export async function loadRealCliReport(reportPath, expectedAgents = EXPECTED_REAL_CLI_AGENTS) {
  let content;
  try {
    content = await readFile(reportPath, "utf8");
  } catch (err) {
    const code = /** @type {{ code?: string }} */ (err)?.code;
    if (code === "ENOENT") {
      return makeSyntheticFailedRealCliReport(
        expectedAgents,
        "No real-cli-report.json artifact was uploaded",
        true,
      );
    }
    const message = err instanceof Error ? err.message : String(err);
    return makeSyntheticFailedRealCliReport(
      expectedAgents,
      `Failed to read real-CLI report: ${message}`,
      false,
    );
  }

  try {
    const parsed = JSON.parse(content);
    return normalizeRealCliReport(parsed, expectedAgents);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return makeSyntheticFailedRealCliReport(
      expectedAgents,
      `Failed to parse real-CLI report JSON: ${message}`,
      false,
    );
  }
}

/**
 * @param {string | undefined} outcome
 * @returns {string}
 */
function formatOutcome(outcome) {
  if (outcome === "success") return "pass";
  if (!outcome) return "missing";
  return outcome;
}

/**
 * @param {RealCliAgentReport} agent
 * @returns {string}
 */
function formatAgentVersion(agent) {
  if (agent.version) return sanitizeCell(agent.version);
  if (agent.installStatus === "install_failed") return "install failed";
  return "missing";
}

/**
 * @param {string} snippet
 * @returns {string}
 */
function formatCompactDiffSnippet(snippet) {
  const safe = snippet.replace(/```/g, "` ` `").trim();
  if (!safe) return "";
  const lines = safe.split(/\r?\n/);
  const truncatedLines = lines.slice(0, MAX_DRIFT_SNIPPET_LINES);
  let text = truncatedLines.join("\n");
  const clippedByLines = lines.length > MAX_DRIFT_SNIPPET_LINES;
  if (text.length > MAX_DRIFT_SNIPPET_CHARS) {
    text = `${text.slice(0, MAX_DRIFT_SNIPPET_CHARS)}...`;
  } else if (clippedByLines) {
    text = `${text}\n... (${lines.length - MAX_DRIFT_SNIPPET_LINES} more line(s))`;
  }
  return text;
}

/**
 * Formats the Real Agent CLI TUI Drift Check markdown section.
 *
 * @param {RealCliNightlyReport} realCliReport
 * @returns {string[]}
 */
function formatRealCliSection(realCliReport) {
  /** @type {string[]} */
  const lines = [
    "",
    "### Real Agent CLI TUI Drift Check",
    "",
    `- **Environment**: \`tmux\` ${sanitizeCell(realCliReport.tmuxVersion)}, \`@getpaseo/cli\` ${sanitizeCell(realCliReport.paseoVersion)}, Node ${sanitizeCell(realCliReport.nodeVersion)} | **Redacted screens artifact**: \`${sanitizeCell(realCliReport.artifactName)}\``,
  ];

  if (realCliReport.missing || realCliReport.error) {
    lines.push(
      `- **Report status**: \`UNTESTED\` — ${sanitizeCell(realCliReport.error ?? "real-cli-report.json missing")} (not confirmed UI drift)`,
    );
  }
  if (realCliReport.pluginLogs && realCliReport.pluginLogs.status !== "pass") {
    const detail = realCliReport.pluginLogs.message
      ? ` — ${sanitizeCell(realCliReport.pluginLogs.message)}`
      : "";
    lines.push(`- **Plugin logs**: \`${sanitizeCell(realCliReport.pluginLogs.status.toUpperCase())}\`${detail}`);
  }

  const headerCols = [
    "Agent",
    "CLI Version",
    "Status",
    "Canary",
    "Scenarios (pass/fail/untested)",
    "Text Diffs (informational)",
  ];
  const separator = headerCols.map(() => "---");
  const rows = realCliReport.agents.map((agent) => {
    const statusLabel = agent.status === "pass" ? "PASS" : agent.status === "fail" ? "FAIL" : "UNTESTED";
    const scenarioCounts = `${agent.summary.passed}/${agent.summary.failed}/${agent.summary.untested}`;
    const driftLabel = agent.summary.textDriftCount > 0 ? `${agent.summary.textDriftCount} changed` : "none";
    const cols = [
      `\`${sanitizeCell(agent.agent)}\``,
      formatAgentVersion(agent),
      statusLabel,
      sanitizeCell(agent.canary.status),
      scenarioCounts,
      driftLabel,
    ];
    return `| ${cols.join(" | ")} |`;
  });

  lines.push("", `| ${headerCols.join(" | ")} |`, `| ${separator.join(" | ")} |`, ...rows);

  /** @type {string[]} */
  const parserFailures = [];
  /** @type {string[]} */
  const untestedItems = [];
  /** @type {string[]} */
  const textDiffItems = [];

  if (realCliReport.pluginLogs?.status === "fail") {
    parserFailures.push(
      `- **pluginLogs**: ${sanitizeCell(realCliReport.pluginLogs.message ?? "Uncaught plugin error detected")}`,
    );
  } else if (realCliReport.pluginLogs?.status === "untested") {
    untestedItems.push(
      `- **pluginLogs**: ${sanitizeCell(realCliReport.pluginLogs.message ?? "Plugin log verification did not run")}`,
    );
  }

  for (const agent of realCliReport.agents) {
    const version = formatAgentVersion(agent);
    const agentLabel = `**\`${sanitizeCell(agent.agent)}\`** (${version})`;

    if (agent.canary.status === "fail") {
      parserFailures.push(
        `- ${agentLabel} — **canary**: ${sanitizeCell(agent.canary.message ?? "Canary check failed")}`,
      );
    }

    if (agent.installStatus !== "installed") {
      const reason =
        agent.installError ??
        (agent.installStatus === "install_failed" ? "CLI installation failed" : "CLI binary not found");
      untestedItems.push(`- ${agentLabel} — **${sanitizeCell(agent.installStatus)}**: ${sanitizeCell(reason)}`);
    } else if (agent.canary.status === "untested") {
      untestedItems.push(
        `- ${agentLabel} — **canary**: ${sanitizeCell(agent.canary.message ?? "Canary was skipped or did not run")}`,
      );
    }

    for (const sc of agent.scenarios) {
      if (sc.status === "fail") {
        const detail = sc.failures.length > 0 ? sc.failures.map(sanitizeCell).join("; ") : "Parser check failed";
        parserFailures.push(`- ${agentLabel} — \`${sanitizeCell(sc.scenario)}\` (${sc.kind}): ${detail}`);
      } else if (sc.status === "untested") {
        if (agent.installStatus === "installed") {
          const reason = sanitizeCell(sc.untestedReason ?? "Screen was not captured");
          untestedItems.push(`- ${agentLabel} — \`${sanitizeCell(sc.scenario)}\` (${sc.kind}): ${reason}`);
        }
      } else if (sc.textDrift?.changed) {
        const unit = sc.kind === "sequence" ? "step(s)" : "line(s)";
        const header = `- ${agentLabel} — \`${sanitizeCell(sc.scenario)}\` (${sc.kind}, ${sc.textDrift.changedLines} changed ${unit})`;
        const snippet = formatCompactDiffSnippet(sc.textDrift.summary);
        if (snippet) {
          textDiffItems.push(`${header}\n  \`\`\`diff\n${snippet}\n  \`\`\``);
        } else {
          textDiffItems.push(header);
        }
      }
    }
  }

  if (parserFailures.length > 0) {
    lines.push(
      "",
      "#### Parser / Canary Failures",
      "",
      "_UI compatibility issue: plugin parsers or real-CLI canary assertions failed on freshly captured screens._",
      "",
      ...parserFailures,
    );
  }

  if (untestedItems.length > 0 || realCliReport.missing || realCliReport.error) {
    lines.push(
      "",
      "#### Untested (Not Captured / CLI Unavailable)",
      "",
      "_Not tested — these entries reflect CLI install/launch/capture failures or missing artifacts, **NOT** confirmed UI drift._",
      "",
      ...(untestedItems.length > 0
        ? untestedItems
        : [`- ${sanitizeCell(realCliReport.error ?? "Real-CLI report was missing")}`]),
    );
  }

  if (textDiffItems.length > 0) {
    lines.push(
      "",
      "#### Text / Layout Diffs (Parsers OK — Informational)",
      "",
      "_Informational only — plugin parsers recognized every screen below; text/layout diffs alone do not fail the check._",
      "",
      ...textDiffItems,
    );
  }

  return lines;
}

/**
 * Formats the rolling tracking issue body for a failing nightly compatibility run.
 *
 * @param {{
 *   reports: readonly MatrixCompatReport[];
 *   realCliReport?: RealCliNightlyReport;
 *   runUrl: string;
 *   runId?: string;
 *   sha?: string;
 *   timestamp: string;
 * }} params
 * @returns {string}
 */
export function formatIssueBody({ reports, realCliReport, runUrl, runId, sha, timestamp }) {
  const shortSha = sha ? sha.slice(0, 7) : "unknown";
  const failingLegs = reports.filter((r) => !isReportPassing(r));
  const headerCols = [
    "Node",
    "Resolved Node",
    "`@getpaseo/cli`",
    "Setup",
    ...EXPECTED_SUITES,
    "Result",
  ];
  const separator = headerCols.map(() => "---");
  const rows = reports.map((report) => {
    const passing = isReportPassing(report);
    const cols = [
      sanitizeCell(report.matrixNode),
      sanitizeCell(report.nodeVersion),
      sanitizeCell(report.paseoVersion),
      sanitizeCell(formatOutcome(report.setup)),
      ...EXPECTED_SUITES.map((suite) => sanitizeCell(formatOutcome(report.steps[suite]))),
      passing ? "PASS" : "FAIL",
    ];
    return `| ${cols.join(" | ")} |`;
  });

  const failureDetails = failingLegs.map((report) => {
    /** @type {string[]} */
    const reasons = [];
    if (report.error) reasons.push(report.error);
    if (report.setup !== "success") reasons.push(`setup=${report.setup}`);
    for (const suite of EXPECTED_SUITES) {
      const outcome = report.steps[suite];
      if (outcome !== "success") {
        reasons.push(`${suite}=${outcome ?? "missing"}`);
      }
    }
    return `- **Node ${sanitizeCell(report.matrixNode)}** (${sanitizeCell(report.nodeVersion)}, \`@getpaseo/cli\` ${sanitizeCell(report.paseoVersion)}): ${reasons.join(", ")}`;
  });

  const matrixFailureLines =
    failureDetails.length > 0
      ? failureDetails
      : realCliReport && reports.length > 0
        ? ["- None (all Node / `@getpaseo/cli` matrix legs passed)."]
        : ["- Unknown failure (no passing matrix reports found)"];

  const runLabel = runId ? `#${runId}` : "latest run";
  const realCliLines = realCliReport ? formatRealCliSection(realCliReport) : [];
  const footerText = realCliReport
    ? "_Managed automatically by `.github/workflows/ci-nightly-compat.yml`. This single issue is updated in-place on subsequent failures and closed automatically once all matrix legs and real-CLI checks pass._"
    : "_Managed automatically by `.github/workflows/ci-nightly-compat.yml`. This single issue is updated in-place on subsequent failures and closed automatically once all matrix legs pass._";

  const body = [
    ISSUE_MARKER,
    "## Nightly Upstream Compatibility Alert",
    "",
    "The non-blocking nightly compatibility check detected one or more failures against `@getpaseo/cli@latest` and/or upcoming Node.js versions.",
    "",
    `- **Latest run**: [${runLabel}](${runUrl})`,
    `- **Commit**: \`${shortSha}\``,
    `- **Updated (UTC)**: \`${timestamp}\``,
    "",
    `| ${headerCols.join(" | ")} |`,
    `| ${separator.join(" | ")} |`,
    ...rows,
    "",
    "### Failing legs",
    "",
    ...matrixFailureLines,
    ...realCliLines,
    "",
    "---",
    footerText,
  ].join("\n");

  if (body.length <= MAX_ISSUE_BODY_CHARS) {
    return body;
  }

  const artifactHint = sanitizeCell(realCliReport?.artifactName ?? "real-cli-captured-screens");
  const truncationNotice = `\n\n...(truncated to stay within GitHub issue body size limits — inspect workflow logs and the \`${artifactHint}\` artifact for full details)\n\n---\n${footerText}`;
  return `${body.slice(0, MAX_ISSUE_BODY_CHARS - truncationNotice.length)}${truncationNotice}`;
}

/**
 * Formats the recovery comment posted before closing the tracking issue.
 *
 * @param {{
 *   reports: readonly MatrixCompatReport[];
 *   realCliReport?: RealCliNightlyReport;
 *   runUrl: string;
 *   runId?: string;
 *   sha?: string;
 *   timestamp: string;
 * }} params
 * @returns {string}
 */
export function formatRecoveryComment({ reports, realCliReport, runUrl, runId, sha, timestamp }) {
  const shortSha = sha ? sha.slice(0, 7) : "unknown";
  const runLabel = runId ? `#${runId}` : "latest run";
  const versionLines = reports.map(
    (r) =>
      `- **Node ${sanitizeCell(r.matrixNode)}** (${sanitizeCell(r.nodeVersion)}) with \`@getpaseo/cli\` ${sanitizeCell(r.paseoVersion)}: all ${EXPECTED_SUITES.length} suites passed`,
  );

  if (realCliReport) {
    const cliSummary = realCliReport.agents
      .map((a) => `\`${sanitizeCell(a.agent)}\` ${formatAgentVersion(a)}`)
      .join(", ");
    const totalTextDiffs = realCliReport.agents.reduce((sum, a) => sum + a.summary.textDriftCount, 0);
    const driftSuffix = totalTextDiffs > 0 ? ` (${totalTextDiffs} informational text diff(s))` : "";
    versionLines.push(
      `- **Real Agent CLIs** (\`tmux\` ${sanitizeCell(realCliReport.tmuxVersion)}, \`@getpaseo/cli\` ${sanitizeCell(realCliReport.paseoVersion)}): ${cliSummary} — all checks passed${driftSuffix}`,
    );
  }

  return [
    `Nightly compatibility recovered on [${runLabel}](${runUrl}) (\`${shortSha}\`, \`${timestamp}\`).`,
    "",
    versionLines.join("\n"),
    "",
    "Closing this tracking issue automatically.",
  ].join("\n");
}

/**
 * Finds the canonical open nightly compatibility tracking issue (ignoring PRs).
 *
 * @param {readonly GitHubIssue[]} issues
 * @returns {GitHubIssue | null}
 */
export function findTrackingIssue(issues) {
  const matches = issues
    .filter((issue) => !("pull_request" in issue && issue.pull_request))
    .filter((issue) => (typeof issue.body === "string" && issue.body.includes(ISSUE_MARKER)) || issue.title === ISSUE_TITLE)
    .sort((a, b) => a.number - b.number);
  return matches[0] ?? null;
}

/**
 * @param {string | null} linkHeader
 * @returns {string | null}
 */
function parseNextLink(linkHeader) {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(",")) {
    const match = part.match(/<([^>]+)>;\s*rel="next"/);
    if (match) return match[1];
  }
  return null;
}

/**
 * @param {typeof globalThis.fetch} fetchImpl
 * @param {string} url
 * @param {string} token
 * @param {RequestInit} [init]
 * @returns {Promise<Response>}
 */
async function githubRequest(fetchImpl, url, token, init = {}) {
  const response = await fetchImpl(url, {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "paseo-mux-nightly-compat",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`GitHub API ${init.method ?? "GET"} ${url} failed (${response.status}): ${text.slice(0, 300)}`);
  }
  return response;
}

/**
 * Lists open issues in the repository (paginated up to `maxPages`).
 *
 * @param {{
 *   fetchImpl: typeof globalThis.fetch;
 *   apiBaseUrl: string;
 *   owner: string;
 *   repo: string;
 *   token: string;
 *   maxPages?: number;
 * }} params
 * @returns {Promise<GitHubIssue[]>}
 */
async function listOpenIssues({ fetchImpl, apiBaseUrl, owner, repo, token, maxPages = 5 }) {
  /** @type {GitHubIssue[]} */
  const all = [];
  /** @type {string | null} */
  let nextUrl = `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?state=open&per_page=100`;
  let page = 0;

  while (nextUrl && page < maxPages) {
    page += 1;
    const response = await githubRequest(fetchImpl, nextUrl, token);
    const batch = /** @type {GitHubIssue[]} */ (await response.json());
    if (Array.isArray(batch)) {
      all.push(...batch);
    }
    nextUrl = parseNextLink(response.headers.get("link"));
  }
  return all;
}

/**
 * Creates, updates, or closes the single nightly compatibility tracking issue.
 *
 * @param {{
 *   owner: string;
 *   repo: string;
 *   token: string;
 *   reports: readonly MatrixCompatReport[];
 *   realCliReport?: RealCliNightlyReport;
 *   runUrl: string;
 *   runId?: string;
 *   sha?: string;
 *   timestamp?: string;
 *   apiBaseUrl?: string;
 *   fetchImpl?: typeof globalThis.fetch;
 * }} params
 * @returns {Promise<{ action: "created" | "updated" | "closed" | "noop"; issueNumber: number | null; allPassed: boolean }>}
 */
export async function reconcileCompatIssue({
  owner,
  repo,
  token,
  reports,
  realCliReport,
  runUrl,
  runId,
  sha,
  timestamp = new Date().toISOString(),
  apiBaseUrl = "https://api.github.com",
  fetchImpl = globalThis.fetch,
}) {
  const matrixAllPassed = reports.length > 0 && reports.every((report) => isReportPassing(report));
  const realCliPassed = !realCliReport || isRealCliReportPassing(realCliReport);
  const allPassed = matrixAllPassed && realCliPassed;
  const openIssues = await listOpenIssues({ fetchImpl, apiBaseUrl, owner, repo, token });
  const existing = findTrackingIssue(openIssues);
  const baseRepoUrl = `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

  if (!allPassed) {
    const body = formatIssueBody({ reports, realCliReport, runUrl, runId, sha, timestamp });
    if (existing) {
      await githubRequest(fetchImpl, `${baseRepoUrl}/issues/${existing.number}`, token, {
        method: "PATCH",
        body: JSON.stringify({ title: ISSUE_TITLE, body }),
      });
      return { action: "updated", issueNumber: existing.number, allPassed: false };
    }

    const createRes = await githubRequest(fetchImpl, `${baseRepoUrl}/issues`, token, {
      method: "POST",
      body: JSON.stringify({ title: ISSUE_TITLE, body }),
    });
    const created = /** @type {GitHubIssue} */ (await createRes.json());
    return { action: "created", issueNumber: created.number, allPassed: false };
  }

  if (existing) {
    const commentBody = formatRecoveryComment({ reports, realCliReport, runUrl, runId, sha, timestamp });
    await githubRequest(fetchImpl, `${baseRepoUrl}/issues/${existing.number}/comments`, token, {
      method: "POST",
      body: JSON.stringify({ body: commentBody }),
    });
    await githubRequest(fetchImpl, `${baseRepoUrl}/issues/${existing.number}`, token, {
      method: "PATCH",
      body: JSON.stringify({ state: "closed", state_reason: "completed" }),
    });
    return { action: "closed", issueNumber: existing.number, allPassed: true };
  }

  return { action: "noop", issueNumber: null, allPassed: true };
}

/**
 * CLI entry point for `.github/workflows/ci-nightly-compat.yml`.
 */
async function main() {
  const repository = process.env.GITHUB_REPOSITORY ?? "";
  const [owner, repo] = repository.split("/");
  const token = process.env.GITHUB_TOKEN ?? "";
  const reportsDir = process.env.REPORTS_DIR ?? "";
  const expectedNodes = (process.env.EXPECTED_NODES ?? "24,26")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const realCliReportPath = (process.env.REAL_CLI_REPORT_PATH ?? "").trim();
  const parsedExpectedAgents = (process.env.EXPECTED_REAL_CLI_AGENTS ?? EXPECTED_REAL_CLI_AGENTS.join(","))
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const expectedRealCliAgents =
    parsedExpectedAgents.length > 0 ? parsedExpectedAgents : EXPECTED_REAL_CLI_AGENTS;
  const serverUrl = (process.env.GITHUB_SERVER_URL ?? "https://github.com").replace(/\/+$/, "");
  const runId = process.env.GITHUB_RUN_ID ?? "";
  const sha = process.env.GITHUB_SHA ?? "";
  const apiBaseUrl = (process.env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/+$/, "");

  if (!owner || !repo) {
    throw new Error(`Invalid GITHUB_REPOSITORY: ${JSON.stringify(repository)}`);
  }
  if (!token) {
    throw new Error("Missing GITHUB_TOKEN environment variable");
  }
  if (!reportsDir) {
    throw new Error("Missing REPORTS_DIR environment variable");
  }

  const runUrl = runId
    ? `${serverUrl}/${owner}/${repo}/actions/runs/${runId}`
    : `${serverUrl}/${owner}/${repo}/actions`;

  const reports = await loadMatrixReports(reportsDir, expectedNodes);
  const realCliReport = realCliReportPath
    ? await loadRealCliReport(realCliReportPath, expectedRealCliAgents)
    : undefined;
  const result = await reconcileCompatIssue({
    owner,
    repo,
    token,
    reports,
    realCliReport,
    runUrl,
    runId: runId || undefined,
    sha: sha || undefined,
    apiBaseUrl,
  });

  console.log(
    JSON.stringify({
      ...result,
      reports: reports.map((r) => ({
        matrixNode: r.matrixNode,
        nodeVersion: r.nodeVersion,
        paseoVersion: r.paseoVersion,
        ok: r.ok,
      })),
      ...(realCliReport
        ? {
            realCli: {
              ok: realCliReport.ok,
              tmuxVersion: realCliReport.tmuxVersion,
              paseoVersion: realCliReport.paseoVersion,
              agents: realCliReport.agents.map((a) => ({
                agent: a.agent,
                version: a.version,
                status: a.status,
                textDriftCount: a.summary.textDriftCount,
              })),
            },
          }
        : {}),
    }),
  );
}

const invokedPath = process.argv[1];
if (invokedPath && import.meta.url === pathToFileURL(resolve(invokedPath)).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
