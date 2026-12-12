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
    } else if (entry.isFile() && entry.name.endsWith(".json")) {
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
 * @param {string | undefined} outcome
 * @returns {string}
 */
function formatOutcome(outcome) {
  if (outcome === "success") return "pass";
  if (!outcome) return "missing";
  return outcome;
}

/**
 * Formats the rolling tracking issue body for a failing nightly compatibility run.
 *
 * @param {{
 *   reports: readonly MatrixCompatReport[];
 *   runUrl: string;
 *   runId?: string;
 *   sha?: string;
 *   timestamp: string;
 * }} params
 * @returns {string}
 */
export function formatIssueBody({ reports, runUrl, runId, sha, timestamp }) {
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

  const runLabel = runId ? `#${runId}` : "latest run";
  return [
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
    ...(failureDetails.length > 0 ? failureDetails : ["- Unknown failure (no passing matrix reports found)"]),
    "",
    "---",
    "_Managed automatically by `.github/workflows/ci-nightly-compat.yml`. This single issue is updated in-place on subsequent failures and closed automatically once all matrix legs pass._",
  ].join("\n");
}

/**
 * Formats the recovery comment posted before closing the tracking issue.
 *
 * @param {{
 *   reports: readonly MatrixCompatReport[];
 *   runUrl: string;
 *   runId?: string;
 *   sha?: string;
 *   timestamp: string;
 * }} params
 * @returns {string}
 */
export function formatRecoveryComment({ reports, runUrl, runId, sha, timestamp }) {
  const shortSha = sha ? sha.slice(0, 7) : "unknown";
  const runLabel = runId ? `#${runId}` : "latest run";
  const versions = reports
    .map(
      (r) =>
        `- **Node ${sanitizeCell(r.matrixNode)}** (${sanitizeCell(r.nodeVersion)}) with \`@getpaseo/cli\` ${sanitizeCell(r.paseoVersion)}: all ${EXPECTED_SUITES.length} suites passed`,
    )
    .join("\n");

  return [
    `Nightly compatibility recovered on [${runLabel}](${runUrl}) (\`${shortSha}\`, \`${timestamp}\`).`,
    "",
    versions,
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
  runUrl,
  runId,
  sha,
  timestamp = new Date().toISOString(),
  apiBaseUrl = "https://api.github.com",
  fetchImpl = globalThis.fetch,
}) {
  const allPassed = reports.length > 0 && reports.every((report) => isReportPassing(report));
  const openIssues = await listOpenIssues({ fetchImpl, apiBaseUrl, owner, repo, token });
  const existing = findTrackingIssue(openIssues);
  const baseRepoUrl = `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

  if (!allPassed) {
    const body = formatIssueBody({ reports, runUrl, runId, sha, timestamp });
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
    const commentBody = formatRecoveryComment({ reports, runUrl, runId, sha, timestamp });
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
  const result = await reconcileCompatIssue({
    owner,
    repo,
    token,
    reports,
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
