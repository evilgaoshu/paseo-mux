import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  EXPECTED_REAL_CLI_AGENTS,
  EXPECTED_SUITES,
  findTrackingIssue,
  formatIssueBody,
  formatRecoveryComment,
  ISSUE_MARKER,
  ISSUE_TITLE,
  isRealCliReportPassing,
  isReportPassing,
  loadMatrixReports,
  loadRealCliReport,
  type MatrixCompatReport,
  normalizeRealCliReport,
  type RealCliAgentReport,
  type RealCliNightlyReport,
  reconcileCompatIssue,
} from "../../.github/scripts/nightly-compat-issue.mjs";

function makePassingReport(matrixNode: string, nodeVersion: string, paseoVersion = "0.21.1"): MatrixCompatReport {
  const steps: Record<string, string> = {};
  for (const suite of EXPECTED_SUITES) {
    steps[suite] = "success";
  }
  return {
    matrixNode,
    nodeVersion,
    paseoVersion,
    herdrCoreVersion: "hc 0.1.23",
    setup: "success",
    steps,
    ok: true,
  };
}

function makeFailingReport(
  matrixNode: string,
  nodeVersion: string,
  overrides: Partial<MatrixCompatReport> = {},
): MatrixCompatReport {
  const base = makePassingReport(matrixNode, nodeVersion);
  return {
    ...base,
    steps: {
      ...base.steps,
      "e2e-frontend": "failure",
      ...(overrides.steps ?? {}),
    },
    ok: false,
    ...overrides,
  };
}

function makePassingRealCliAgent(
  agent: string,
  version: string,
  overrides: Partial<RealCliAgentReport> = {},
): RealCliAgentReport {
  const scenarios = overrides.scenarios ?? [
    {
      scenario: "trust-prompt",
      kind: "static",
      status: "pass",
      failures: [],
    },
    {
      scenario: "idle",
      kind: "static",
      status: "pass",
      failures: [],
    },
  ];
  return {
    agent,
    version,
    installStatus: "installed",
    status: "pass",
    canary: { status: "pass" },
    scenarios,
    summary: {
      passed: scenarios.filter((s) => s.status === "pass").length,
      failed: scenarios.filter((s) => s.status === "fail").length,
      untested: scenarios.filter((s) => s.status === "untested").length,
      textDriftCount: scenarios.filter((s) => s.textDrift?.changed === true).length,
    },
    ...overrides,
  };
}

function makePassingRealCliReport(overrides: Partial<RealCliNightlyReport> = {}): RealCliNightlyReport {
  return {
    schemaVersion: 1,
    generatedAt: "2026-12-13T04:30:00.000Z",
    platform: "linux",
    nodeVersion: "v24.11.0",
    tmuxVersion: "tmux 3.4",
    paseoVersion: "0.22.2",
    artifactName: "real-cli-captured-screens",
    isolatedOnly: true,
    pluginLogs: { status: "pass" },
    agents: [
      makePassingRealCliAgent("claude", "2.1.350 (Claude Code)"),
      makePassingRealCliAgent("codex", "codex-cli 0.180.0"),
      makePassingRealCliAgent("pi", "1.10.0"),
      makePassingRealCliAgent("agy", "1.6.0"),
    ],
    ok: true,
    ...overrides,
  };
}

interface RecordedCall {
  method: string;
  url: string;
  body: unknown;
}

function createMockFetch(
  handler: (call: RecordedCall) => { status?: number; headers?: Record<string, string>; body?: unknown },
): { fetchImpl: typeof globalThis.fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const call: RecordedCall = { method, url, body };
    calls.push(call);
    const res = handler(call);
    const status = res.status ?? 200;
    const headers = new Headers({
      "content-type": "application/json",
      ...(res.headers ?? {}),
    });
    return new Response(res.body !== undefined ? JSON.stringify(res.body) : "", { status, headers });
  }) as typeof globalThis.fetch;

  return { fetchImpl, calls };
}

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("nightly-compat-issue", () => {
  it("creates one tracking issue with marker when failing and no open issue exists", async () => {
    const { fetchImpl, calls } = createMockFetch((call) => {
      if (call.method === "GET") return { body: [] };
      if (call.method === "POST" && call.url.endsWith("/issues")) {
        return { status: 201, body: { number: 301, title: ISSUE_TITLE } };
      }
      throw new Error(`Unexpected call: ${call.method} ${call.url}`);
    });

    const reports = [
      makePassingReport("24", "v24.11.0", "0.22.0"),
      makeFailingReport("26", "v26.15.0", { paseoVersion: "0.22.0" }),
    ];

    const result = await reconcileCompatIssue({
      owner: "evilgaoshu",
      repo: "paseo-mux",
      token: "test-token",
      reports,
      runUrl: "https://github.com/evilgaoshu/paseo-mux/actions/runs/999",
      runId: "999",
      sha: "abcdef1234567890",
      timestamp: "2026-12-12T04:23:00.000Z",
      fetchImpl,
    });

    expect(result).toEqual({ action: "created", issueNumber: 301, allPassed: false });
    expect(calls).toHaveLength(2);
    expect(calls[1].method).toBe("POST");
    expect(calls[1].url).toBe("https://api.github.com/repos/evilgaoshu/paseo-mux/issues");
    const payload = calls[1].body as { title: string; body: string };
    expect(payload.title).toBe(ISSUE_TITLE);
    expect(payload.body).toContain(ISSUE_MARKER);
    expect(payload.body).toContain("https://github.com/evilgaoshu/paseo-mux/actions/runs/999");
    expect(payload.body).toContain("v24.11.0");
    expect(payload.body).toContain("v26.15.0");
    expect(payload.body).toContain("0.22.0");
    expect(payload.body).toContain("e2e-frontend=failure");
  });

  it("updates existing open tracking issue in-place on failure without creating a duplicate", async () => {
    const { fetchImpl, calls } = createMockFetch((call) => {
      if (call.method === "GET") {
        return {
          body: [
            { number: 12, title: ISSUE_TITLE, body: ISSUE_MARKER, pull_request: { url: "https://example/pr/12" } },
            { number: 45, title: "Unrelated issue", body: "hello" },
            { number: 88, title: "Old title", body: `${ISSUE_MARKER}\nprevious failure` },
          ],
        };
      }
      if (call.method === "PATCH" && call.url.endsWith("/issues/88")) {
        return { body: { number: 88, title: ISSUE_TITLE } };
      }
      throw new Error(`Unexpected call: ${call.method} ${call.url}`);
    });

    const reports = [
      makeFailingReport("24", "v24.11.0", {
        paseoVersion: "0.22.1",
        steps: { ...makePassingReport("24", "v24.11.0").steps, "e2e-daemon": "failure" },
      }),
      makePassingReport("26", "v26.15.0", "0.22.1"),
    ];

    const result = await reconcileCompatIssue({
      owner: "evilgaoshu",
      repo: "paseo-mux",
      token: "test-token",
      reports,
      runUrl: "https://github.com/evilgaoshu/paseo-mux/actions/runs/1001",
      runId: "1001",
      sha: "1234567890abcdef",
      timestamp: "2026-12-13T04:23:00.000Z",
      fetchImpl,
    });

    expect(result).toEqual({ action: "updated", issueNumber: 88, allPassed: false });
    expect(calls).toHaveLength(2);
    expect(calls[1].method).toBe("PATCH");
    expect(calls[1].url).toBe("https://api.github.com/repos/evilgaoshu/paseo-mux/issues/88");
    const payload = calls[1].body as { title: string; body: string };
    expect(payload.title).toBe(ISSUE_TITLE);
    expect(payload.body).toContain(ISSUE_MARKER);
    expect(payload.body).toContain("e2e-daemon=failure");
    expect(payload.body).toContain("0.22.1");
  });

  it("posts recovery comment and closes existing open tracking issue when all legs pass", async () => {
    const { fetchImpl, calls } = createMockFetch((call) => {
      if (call.method === "GET") {
        return {
          body: [{ number: 88, title: ISSUE_TITLE, body: `${ISSUE_MARKER}\nold body` }],
        };
      }
      if (call.method === "POST" && call.url.endsWith("/issues/88/comments")) {
        return { status: 201, body: { id: 500 } };
      }
      if (call.method === "PATCH" && call.url.endsWith("/issues/88")) {
        return { body: { number: 88, state: "closed" } };
      }
      throw new Error(`Unexpected call: ${call.method} ${call.url}`);
    });

    const reports = [
      makePassingReport("24", "v24.11.0", "0.22.2"),
      makePassingReport("26", "v26.15.0", "0.22.2"),
    ];

    const result = await reconcileCompatIssue({
      owner: "evilgaoshu",
      repo: "paseo-mux",
      token: "test-token",
      reports,
      runUrl: "https://github.com/evilgaoshu/paseo-mux/actions/runs/1002",
      runId: "1002",
      sha: "fedcba9876543210",
      timestamp: "2026-12-14T04:23:00.000Z",
      fetchImpl,
    });

    expect(result).toEqual({ action: "closed", issueNumber: 88, allPassed: true });
    expect(calls).toHaveLength(3);
    expect(calls[1].method).toBe("POST");
    expect(calls[1].url).toBe("https://api.github.com/repos/evilgaoshu/paseo-mux/issues/88/comments");
    const comment = calls[1].body as { body: string };
    expect(comment.body).toContain("recovered");
    expect(comment.body).toContain("https://github.com/evilgaoshu/paseo-mux/actions/runs/1002");
    expect(comment.body).toContain("0.22.2");
    expect(calls[2].method).toBe("PATCH");
    expect(calls[2].body).toEqual({ state: "closed", state_reason: "completed" });
  });

  it("is a no-op when all matrix legs pass and no open tracking issue exists", async () => {
    const { fetchImpl, calls } = createMockFetch((call) => {
      if (call.method === "GET") {
        return { body: [{ number: 10, title: "Regular bug", body: "nothing here" }] };
      }
      throw new Error(`Unexpected call: ${call.method} ${call.url}`);
    });

    const reports = [
      makePassingReport("24", "v24.11.0"),
      makePassingReport("26", "v26.15.0"),
    ];

    const result = await reconcileCompatIssue({
      owner: "evilgaoshu",
      repo: "paseo-mux",
      token: "test-token",
      reports,
      runUrl: "https://github.com/evilgaoshu/paseo-mux/actions/runs/1003",
      fetchImpl,
    });

    expect(result).toEqual({ action: "noop", issueNumber: null, allPassed: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("GET");
  });

  it("handles missing, partial, and malformed matrix reports as failures", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nightly-compat-test-"));
    tempDirs.push(dir);

    // Only write Node 24 passing; omit Node 26 completely.
    await writeFile(
      join(dir, "compat-report-node-24.json"),
      JSON.stringify(makePassingReport("24", "v24.11.0")),
      "utf8",
    );

    const partialReports = await loadMatrixReports(dir, ["24", "26"]);
    expect(partialReports).toHaveLength(2);
    expect(partialReports[0].matrixNode).toBe("24");
    expect(partialReports[0].ok).toBe(true);
    expect(partialReports[1].matrixNode).toBe("26");
    expect(partialReports[1].ok).toBe(false);
    expect(partialReports[1].missing).toBe(true);

    // Ensure reconcile treats partial reports as failure (opens issue, never closes/no-ops).
    const { fetchImpl } = createMockFetch((call) => {
      if (call.method === "GET") return { body: [] };
      if (call.method === "POST") return { status: 201, body: { number: 404 } };
      throw new Error(`Unexpected call: ${call.method} ${call.url}`);
    });

    const res = await reconcileCompatIssue({
      owner: "evilgaoshu",
      repo: "paseo-mux",
      token: "test-token",
      reports: partialReports,
      runUrl: "https://github.com/evilgaoshu/paseo-mux/actions/runs/1004",
      fetchImpl,
    });
    expect(res).toEqual({ action: "created", issueNumber: 404, allPassed: false });

    // Non-existent reports directory should synthesize missing reports for all expected nodes.
    const missingDirReports = await loadMatrixReports(join(dir, "does-not-exist"), ["24", "26"]);
    expect(missingDirReports).toHaveLength(2);
    expect(missingDirReports.every((r) => r.missing && !r.ok)).toBe(true);

    // Nested directory + malformed JSON should be captured as failure.
    const nestedDir = join(dir, "nested");
    await mkdir(nestedDir, { recursive: true });
    await writeFile(join(nestedDir, "compat-report-node-26.json"), "{ not valid json", "utf8");
    const malformedReports = await loadMatrixReports(dir, ["24", "26"]);
    const node26 = malformedReports.find((r) => r.matrixNode === "26");
    expect(node26?.ok).toBe(false);
    expect(node26?.error).toContain("Failed to parse report JSON");
  });

  it("rejects reports with missing expected suites or failed setup even if ok=true", () => {
    const missingSuite = makePassingReport("24", "v24.11.0");
    delete missingSuite.steps["e2e-frontend"];
    expect(isReportPassing(missingSuite)).toBe(false);

    const failedSetup = makePassingReport("24", "v24.11.0");
    failedSetup.setup = "failure";
    expect(isReportPassing(failedSetup)).toBe(false);

    const skippedSuite = makePassingReport("24", "v24.11.0");
    skippedSuite.steps.test = "skipped";
    expect(isReportPassing(skippedSuite)).toBe(false);
  });

  it("follows GitHub API pagination and ignores PRs when searching for existing tracking issue", async () => {
    const page2Url = "https://api.github.com/repos/evilgaoshu/paseo-mux/issues?state=open&per_page=100&page=2";
    const { fetchImpl, calls } = createMockFetch((call) => {
      if (call.method === "GET" && !call.url.includes("page=2")) {
        return {
          headers: { link: `<${page2Url}>; rel="next"` },
          body: [{ number: 5, title: ISSUE_TITLE, body: ISSUE_MARKER, pull_request: {} }],
        };
      }
      if (call.method === "GET" && call.url.includes("page=2")) {
        return {
          body: [{ number: 120, title: ISSUE_TITLE, body: "legacy issue without marker" }],
        };
      }
      if (call.method === "PATCH" && call.url.endsWith("/issues/120")) {
        return { body: { number: 120 } };
      }
      throw new Error(`Unexpected call: ${call.method} ${call.url}`);
    });

    const result = await reconcileCompatIssue({
      owner: "evilgaoshu",
      repo: "paseo-mux",
      token: "test-token",
      reports: [makeFailingReport("24", "v24.11.0"), makePassingReport("26", "v26.15.0")],
      runUrl: "https://github.com/evilgaoshu/paseo-mux/actions/runs/1005",
      fetchImpl,
    });

    expect(result).toEqual({ action: "updated", issueNumber: 120, allPassed: false });
    expect(calls).toHaveLength(3);
  });

  it("sanitizes pipe and newline characters in markdown table cells and picks lowest matching issue deterministically", () => {
    const body = formatIssueBody({
      reports: [
        makeFailingReport("24", "v24.11.0\nextra", {
          paseoVersion: "0.22.0|canary",
        }),
      ],
      runUrl: "https://github.com/evilgaoshu/paseo-mux/actions/runs/1006",
      runId: "1006",
      sha: "1234567",
      timestamp: "2026-12-12T04:23:00.000Z",
    });

    expect(body).toContain("v24.11.0 extra");
    expect(body).toContain("0.22.0\\|canary");

    const found = findTrackingIssue([
      { number: 99, title: ISSUE_TITLE, body: ISSUE_MARKER },
      { number: 42, title: ISSUE_TITLE, body: ISSUE_MARKER },
    ]);
    expect(found?.number).toBe(42);
  });

  it("includes rex-smoke in EXPECTED_SUITES and fails report + issue reconciliation when rex-smoke fails or is missing (#251)", async () => {
    expect(EXPECTED_SUITES).toContain("rex-smoke");

    const failedRex = makePassingReport("24", "v24.11.0");
    failedRex.steps["rex-smoke"] = "failure";
    expect(isReportPassing(failedRex)).toBe(false);

    const missingRex = makePassingReport("24", "v24.11.0");
    delete missingRex.steps["rex-smoke"];
    expect(isReportPassing(missingRex)).toBe(false);

    const { fetchImpl, calls } = createMockFetch((call) => {
      if (call.method === "GET") return { body: [] };
      if (call.method === "POST" && call.url.endsWith("/issues")) {
        return { status: 201, body: { number: 512, title: ISSUE_TITLE } };
      }
      throw new Error(`Unexpected call: ${call.method} ${call.url}`);
    });

    const result = await reconcileCompatIssue({
      owner: "evilgaoshu",
      repo: "paseo-mux",
      token: "test-token",
      reports: [failedRex, makePassingReport("26", "v26.15.0")],
      runUrl: "https://github.com/evilgaoshu/paseo-mux/actions/runs/2001",
      runId: "2001",
      sha: "abcdef1234567890",
      timestamp: "2026-12-15T04:23:00.000Z",
      fetchImpl,
    });

    expect(result).toEqual({ action: "created", issueNumber: 512, allPassed: false });
    const payload = calls[1]!.body as { title: string; body: string };
    expect(payload.body).toContain("| rex-smoke |");
    expect(payload.body).toContain("rex-smoke=failure");
  });

  it("keeps ci-nightly-compat.yml in sync with scripts/read-compat.mjs and EXPECTED_SUITES (#251)", async () => {
    const workflowPath = fileURLToPath(new URL("../../.github/workflows/ci-nightly-compat.yml", import.meta.url));
    const yaml = await readFile(workflowPath, "utf8");

    // Reads herdr-core and Rex baselines dynamically from server/compat.ts via scripts/read-compat.mjs.
    expect(yaml).toContain("node ../scripts/read-compat.mjs herdrCore.version");
    expect(yaml).toContain("node ../scripts/read-compat.mjs herdrCore.linuxX64Sha256");
    expect(yaml).toContain("node ../scripts/read-compat.mjs rex.commit");
    expect(yaml).toContain("node ../scripts/read-compat.mjs rex.linuxAmd64Sha256");
    expect(yaml).not.toMatch(/HERDR_CORE_VERSION:/);
    expect(yaml).not.toMatch(/HERDR_CORE_SHA256_LINUX_X86_64:/);
    expect(yaml).not.toMatch(/REX_COMMIT:/);
    expect(yaml).not.toMatch(/REX_SHA256_LINUX_AMD64:/);
    expect(yaml).not.toMatch(/Install herdr-core \d+\.\d+/);
    expect(yaml).not.toMatch(/Install Rex \d+\.\d+/);

    // Runs test:rex-smoke under PASEO_MUX_E2E_REQUIRED=1 and wires every EXPECTED_SUITES entry into the report.
    expect(yaml).toMatch(/id:\s*rex_smoke[\s\S]*PASEO_MUX_E2E_REQUIRED:\s*"1"[\s\S]*run:\s*npm run test:rex-smoke/);
    expect(yaml).toMatch(/STEP_REX_SMOKE:\s*\$\{\{\s*steps\.rex_smoke\.outcome\s*\}\}/);
    for (const suite of EXPECTED_SUITES) {
      expect(yaml, `compat report must include suite ${suite}`).toMatch(
        new RegExp(`(?:"${suite}"|${suite})\\s*:`),
      );
    }
  });

  it("treats real-CLI report with informational text diffs only as passing (noop when no issue, closes existing with CLI versions)", async () => {
    const realCliReport = makePassingRealCliReport({
      agents: [
        makePassingRealCliAgent("claude", "2.1.351 (Claude Code)", {
          scenarios: [
            {
              scenario: "trust-prompt",
              kind: "static",
              status: "pass",
              failures: [],
              textDrift: {
                changed: true,
                changedLines: 2,
                summary: "- old banner\n+ new banner",
              },
            },
          ],
          summary: { passed: 1, failed: 0, untested: 0, textDriftCount: 1 },
        }),
        makePassingRealCliAgent("codex", "codex-cli 0.181.0"),
        makePassingRealCliAgent("pi", "1.10.1"),
        makePassingRealCliAgent("agy", "1.6.1"),
      ],
    });

    expect(isRealCliReportPassing(realCliReport)).toBe(true);

    const matrixReports = [
      makePassingReport("24", "v24.11.0", "0.22.2"),
      makePassingReport("26", "v26.15.0", "0.22.2"),
    ];

    // No open issue -> noop (never opens an issue on informational text diffs).
    const noopMock = createMockFetch((call) => {
      if (call.method === "GET") return { body: [] };
      throw new Error(`Unexpected call: ${call.method} ${call.url}`);
    });
    const noopResult = await reconcileCompatIssue({
      owner: "evilgaoshu",
      repo: "paseo-mux",
      token: "test-token",
      reports: matrixReports,
      realCliReport,
      runUrl: "https://github.com/evilgaoshu/paseo-mux/actions/runs/3001",
      runId: "3001",
      sha: "1111222233334444",
      timestamp: "2026-12-16T04:23:00.000Z",
      fetchImpl: noopMock.fetchImpl,
    });
    expect(noopResult).toEqual({ action: "noop", issueNumber: null, allPassed: true });
    expect(noopMock.calls).toHaveLength(1);

    // Existing open issue -> closes with CLI versions + tmux version in recovery comment.
    const closeMock = createMockFetch((call) => {
      if (call.method === "GET") {
        return { body: [{ number: 77, title: ISSUE_TITLE, body: `${ISSUE_MARKER}\nold` }] };
      }
      if (call.method === "POST" && call.url.endsWith("/issues/77/comments")) {
        return { status: 201, body: { id: 900 } };
      }
      if (call.method === "PATCH" && call.url.endsWith("/issues/77")) {
        return { body: { number: 77, state: "closed" } };
      }
      throw new Error(`Unexpected call: ${call.method} ${call.url}`);
    });
    const closeResult = await reconcileCompatIssue({
      owner: "evilgaoshu",
      repo: "paseo-mux",
      token: "test-token",
      reports: matrixReports,
      realCliReport,
      runUrl: "https://github.com/evilgaoshu/paseo-mux/actions/runs/3002",
      runId: "3002",
      sha: "1111222233334444",
      timestamp: "2026-12-16T04:23:00.000Z",
      fetchImpl: closeMock.fetchImpl,
    });
    expect(closeResult).toEqual({ action: "closed", issueNumber: 77, allPassed: true });
    const commentPayload = closeMock.calls[1]!.body as { body: string };
    expect(commentPayload.body).toContain("tmux 3.4");
    expect(commentPayload.body).toContain("2.1.351 (Claude Code)");
    expect(commentPayload.body).toContain("codex-cli 0.181.0");
    expect(commentPayload.body).toContain("1.10.1");
    expect(commentPayload.body).toContain("1.6.1");
    expect(commentPayload.body).toContain("1 informational text diff(s)");

    // formatRecoveryComment without realCliReport stays backwards compatible.
    const legacyComment = formatRecoveryComment({
      reports: matrixReports,
      runUrl: "https://github.com/evilgaoshu/paseo-mux/actions/runs/3002",
      timestamp: "2026-12-16T04:23:00.000Z",
    });
    expect(legacyComment).not.toContain("Real Agent CLIs");
  });

  it("opens one tracking issue on real-CLI parser failure and updates it in-place on repeat failure", async () => {
    const failingRealCli = makePassingRealCliReport({
      ok: false,
      agents: [
        makePassingRealCliAgent("claude", "2.2.0 (Claude Code)", {
          status: "fail",
          scenarios: [
            {
              scenario: "trust-prompt",
              kind: "static",
              status: "fail",
              failures: ["parseDialog returned null on trust prompt"],
            },
          ],
          summary: { passed: 0, failed: 1, untested: 0, textDriftCount: 0 },
        }),
        makePassingRealCliAgent("codex", "codex-cli 0.180.0"),
        makePassingRealCliAgent("pi", "1.10.0"),
        makePassingRealCliAgent("agy", "1.6.0"),
      ],
    });
    expect(isRealCliReportPassing(failingRealCli)).toBe(false);

    const matrixReports = [
      makePassingReport("24", "v24.11.0", "0.22.2"),
      makePassingReport("26", "v26.15.0", "0.22.2"),
    ];

    // First failure -> creates single tracking issue.
    const createMock = createMockFetch((call) => {
      if (call.method === "GET") return { body: [] };
      if (call.method === "POST" && call.url.endsWith("/issues")) {
        return { status: 201, body: { number: 601, title: ISSUE_TITLE } };
      }
      throw new Error(`Unexpected call: ${call.method} ${call.url}`);
    });
    const createRes = await reconcileCompatIssue({
      owner: "evilgaoshu",
      repo: "paseo-mux",
      token: "test-token",
      reports: matrixReports,
      realCliReport: failingRealCli,
      runUrl: "https://github.com/evilgaoshu/paseo-mux/actions/runs/3010",
      runId: "3010",
      sha: "aaaa1111bbbb2222",
      timestamp: "2026-12-17T04:23:00.000Z",
      fetchImpl: createMock.fetchImpl,
    });
    expect(createRes).toEqual({ action: "created", issueNumber: 601, allPassed: false });
    const createdBody = (createMock.calls[1]!.body as { body: string }).body;
    expect(createdBody).toContain(ISSUE_MARKER);
    expect(createdBody).toContain("### Real Agent CLI TUI Drift Check");
    expect(createdBody).toContain("real-cli-captured-screens");
    expect(createdBody).toContain("2.2.0 (Claude Code)");
    expect(createdBody).toContain("#### Parser / Canary Failures");
    expect(createdBody).toContain("`trust-prompt` (static): parseDialog returned null on trust prompt");
    expect(createdBody).toContain("None (all Node / `@getpaseo/cli` matrix legs passed).");
    expect(createdBody).not.toContain("Unknown failure (no passing matrix reports found)");

    // Second failure -> updates #601 in-place without duplicating.
    const updateMock = createMockFetch((call) => {
      if (call.method === "GET") {
        return { body: [{ number: 601, title: ISSUE_TITLE, body: createdBody }] };
      }
      if (call.method === "PATCH" && call.url.endsWith("/issues/601")) {
        return { body: { number: 601, title: ISSUE_TITLE } };
      }
      throw new Error(`Unexpected call: ${call.method} ${call.url}`);
    });
    const updateRes = await reconcileCompatIssue({
      owner: "evilgaoshu",
      repo: "paseo-mux",
      token: "test-token",
      reports: matrixReports,
      realCliReport: failingRealCli,
      runUrl: "https://github.com/evilgaoshu/paseo-mux/actions/runs/3011",
      runId: "3011",
      sha: "cccc3333dddd4444",
      timestamp: "2026-12-18T04:23:00.000Z",
      fetchImpl: updateMock.fetchImpl,
    });
    expect(updateRes).toEqual({ action: "updated", issueNumber: 601, allPassed: false });
    expect(updateMock.calls).toHaveLength(2);
    expect(updateMock.calls[1]!.method).toBe("PATCH");

    // Failed or untested pluginLogs also fail closed.
    const failedLogs = makePassingRealCliReport({
      pluginLogs: { status: "fail", message: "Uncaught TypeError in plugin log" },
    });
    expect(isRealCliReportPassing(failedLogs)).toBe(false);
    const untestedLogs = makePassingRealCliReport({
      pluginLogs: { status: "untested", message: "Daemon did not start" },
    });
    expect(isRealCliReportPassing(untestedLogs)).toBe(false);
  });

  it("fails closed on untested agents, missing report JSON, malformed JSON, and omitted expected agents — labeled UNTESTED (not UI drift)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nightly-real-cli-test-"));
    tempDirs.push(dir);

    // 1. Missing report file -> synthetic fail-closed report with all expected agents UNTESTED.
    const missingReport = await loadRealCliReport(join(dir, "does-not-exist.json"));
    expect(missingReport.ok).toBe(false);
    expect(missingReport.missing).toBe(true);
    expect(isRealCliReportPassing(missingReport)).toBe(false);
    expect(missingReport.agents.map((a) => a.agent)).toEqual([...EXPECTED_REAL_CLI_AGENTS]);
    expect(missingReport.agents.every((a) => a.status === "untested")).toBe(true);

    const missingBody = formatIssueBody({
      reports: [makePassingReport("24", "v24.11.0"), makePassingReport("26", "v26.15.0")],
      realCliReport: missingReport,
      runUrl: "https://github.com/evilgaoshu/paseo-mux/actions/runs/3020",
      timestamp: "2026-12-19T04:23:00.000Z",
    });
    expect(missingBody).toContain("UNTESTED");
    expect(missingBody).toContain("#### Untested (Not Captured / CLI Unavailable)");
    expect(missingBody).toContain("**NOT** confirmed UI drift");
    expect(missingBody).not.toContain("#### Parser / Canary Failures");

    // 2. Malformed JSON -> fail-closed with parse error.
    const malformedPath = join(dir, "malformed.json");
    await writeFile(malformedPath, "{ invalid json", "utf8");
    const malformedReport = await loadRealCliReport(malformedPath);
    expect(malformedReport.ok).toBe(false);
    expect(malformedReport.error).toContain("Failed to parse real-CLI report JSON");
    expect(isRealCliReportPassing(malformedReport)).toBe(false);

    // 3. Omitted expected agent (`agy`) -> synthesized as UNTESTED even if raw `ok: true`.
    const partialPath = join(dir, "partial.json");
    await writeFile(
      partialPath,
      JSON.stringify({
        ...makePassingRealCliReport(),
        agents: [
          makePassingRealCliAgent("claude", "2.1.350"),
          makePassingRealCliAgent("codex", "0.180.0"),
          makePassingRealCliAgent("pi", "1.10.0"),
        ],
        ok: true,
      }),
      "utf8",
    );
    const partialReport = await loadRealCliReport(partialPath);
    expect(partialReport.ok).toBe(false);
    expect(isRealCliReportPassing(partialReport)).toBe(false);
    const agyRow = partialReport.agents.find((a) => a.agent === "agy");
    expect(agyRow?.status).toBe("untested");
    expect(agyRow?.installError).toContain("omitted");

    // 4. CLI install failed / scenario capture failed -> normalized as UNTESTED.
    const installFailed = normalizeRealCliReport({
      ...makePassingRealCliReport(),
      agents: [
        makePassingRealCliAgent("claude", "2.1.350"),
        makePassingRealCliAgent("codex", "0.180.0", {
          status: "untested",
          scenarios: [
            {
              scenario: "trust-prompt",
              kind: "static",
              status: "untested",
              failures: [],
              untestedReason: "Capture timed out after 30s",
            },
          ],
        }),
        makePassingRealCliAgent("pi", "1.10.0"),
        {
          agent: "agy",
          version: null,
          installStatus: "install_failed",
          installError: "curl: (22) 503 Service Unavailable",
          status: "untested",
          canary: { status: "untested", message: "CLI install failed" },
          scenarios: [],
          summary: { passed: 0, failed: 0, untested: 1, textDriftCount: 0 },
        },
      ],
    });
    expect(installFailed.ok).toBe(false);
    expect(isRealCliReportPassing(installFailed)).toBe(false);
    const untestedBody = formatIssueBody({
      reports: [makePassingReport("24", "v24.11.0"), makePassingReport("26", "v26.15.0")],
      realCliReport: installFailed,
      runUrl: "https://github.com/evilgaoshu/paseo-mux/actions/runs/3021",
      timestamp: "2026-12-19T04:23:00.000Z",
    });
    expect(untestedBody).toContain("install failed");
    expect(untestedBody).toContain("curl: (22) 503 Service Unavailable");
    expect(untestedBody).toContain("Capture timed out after 30s");
    expect(untestedBody).toContain("#### Untested (Not Captured / CLI Unavailable)");
    expect(untestedBody).not.toContain("#### Parser / Canary Failures");
  });

  it("renders mixed multi-agent real-CLI results (pass+drift, fail, pass, untested) accurately and caps body size", () => {
    const hugeDiff = Array.from({ length: 200 }, (_, i) => `+ line ${i} ${"x".repeat(400)}`).join("\n");
    const mixedReport = makePassingRealCliReport({
      ok: false,
      agents: [
        makePassingRealCliAgent("claude", "2.1.352 (Claude Code)", {
          scenarios: [
            {
              scenario: "input-placeholder",
              kind: "static",
              status: "pass",
              failures: [],
              textDrift: {
                changed: true,
                changedLines: 3,
                summary: "- Try \"fix tests\"\n+ Try \"review PR\"",
              },
            },
            {
              scenario: "input-slash-popup",
              kind: "static",
              status: "pass",
              failures: [],
              textDrift: {
                changed: true,
                changedLines: 200,
                summary: hugeDiff,
              },
            },
          ],
          summary: { passed: 2, failed: 0, untested: 0, textDriftCount: 2 },
        }),
        makePassingRealCliAgent("codex", "codex-cli 0.190.0", {
          status: "fail",
          canary: { status: "fail", message: "Expected idle prompt within 15s" },
          scenarios: [
            {
              scenario: "trust-prompt-allow",
              kind: "sequence",
              status: "fail",
              failures: ["Expected final status idle, got blocked"],
            },
          ],
          summary: { passed: 0, failed: 1, untested: 0, textDriftCount: 0 },
        }),
        makePassingRealCliAgent("pi", "1.10.2"),
        {
          agent: "agy",
          version: null,
          installStatus: "install_failed",
          installError: "Installer download timed out",
          status: "untested",
          canary: { status: "untested", message: "CLI unavailable" },
          scenarios: [],
          summary: { passed: 0, failed: 0, untested: 1, textDriftCount: 0 },
        },
      ],
    });

    const body = formatIssueBody({
      reports: [makePassingReport("24", "v24.11.0"), makePassingReport("26", "v26.15.0")],
      realCliReport: mixedReport,
      runUrl: "https://github.com/evilgaoshu/paseo-mux/actions/runs/3030",
      runId: "3030",
      sha: "deadbeef1234567",
      timestamp: "2026-12-20T04:23:00.000Z",
    });

    expect(body).toContain("| `claude` | 2.1.352 (Claude Code) | PASS | pass | 2/0/0 | 2 changed |");
    expect(body).toContain("| `codex` | codex-cli 0.190.0 | FAIL | fail | 0/1/0 | none |");
    expect(body).toContain("| `pi` | 1.10.2 | PASS | pass | 2/0/0 | none |");
    expect(body).toContain("| `agy` | install failed | UNTESTED | untested | 0/0/1 | none |");
    expect(body).toContain("#### Parser / Canary Failures");
    expect(body).toContain("Expected idle prompt within 15s");
    expect(body).toContain("Expected final status idle, got blocked");
    expect(body).toContain("#### Untested (Not Captured / CLI Unavailable)");
    expect(body).toContain("Installer download timed out");
    expect(body).toContain("#### Text / Layout Diffs (Parsers OK — Informational)");
    expect(body).toContain("`input-placeholder` (static, 3 changed line(s))");
    expect(body.length).toBeLessThanOrEqual(60_000);
  });

  it("keeps the real-CLI canary hardened, SHA-pinned, and wired to the nightly report and the release gate (#192)", async () => {
    const workflow = (name: string) => readFile(fileURLToPath(new URL(`../../.github/workflows/${name}`, import.meta.url)), "utf8");
    const yaml = await workflow("ci-nightly-compat.yml");
    const canary = await workflow("real-cli-canary.yml");
    const gate = await workflow("release-gate.yml");

    // The canary job lives in the reusable real-cli-canary.yml; it only blocks when the caller asks it to.
    expect(canary).toMatch(/on:\s*\n\s+workflow_call:/);
    expect(canary).not.toMatch(/pull_request/);
    expect(canary).toMatch(/continue-on-error:\s*\$\{\{\s*!inputs\.blocking\s*\}\}/);
    expect(canary).toMatch(/permissions:\s*\n\s+contents:\s*read/);
    expect(canary).not.toMatch(/issues:\s*write/);
    expect(canary).not.toContain("secrets.");
    expect(canary).toMatch(/LANG:\s*["']?C\.UTF-8["']?/);
    expect(canary).toMatch(/persist-credentials:\s*false/);
    expect(canary).not.toContain("--include-prompts");
    expect(canary).toContain("node ../scripts/nightly-real-cli-check.mjs");
    expect(canary).toContain("real-cli-report");
    expect(canary).toContain("real-cli-captured-screens");

    // The nightly calls it without blocking; the release gate calls it blocking.
    const realCliMatch = yaml.match(/\n {2}real-cli:\n([\s\S]*?)\n {2}report:\n/);
    expect(realCliMatch, "real-cli job must exist before report job").not.toBeNull();
    const realCliBlock = realCliMatch![1];
    expect(realCliBlock).toContain("uses: ./.github/workflows/real-cli-canary.yml");
    expect(realCliBlock).toMatch(/blocking:\s*false/);
    expect(realCliBlock).toMatch(/permissions:\s*\n\s+contents:\s*read/);
    expect(gate).toMatch(/uses: \.\/\.github\/workflows\/real-cli-canary\.yml\s*\n\s+with:\s*\n\s+blocking:\s*true/);
    expect(gate).not.toMatch(/pull_request/);
    expect(gate).not.toMatch(/^\s*continue-on-error:/m);

    // Every external `uses:` must be pinned to a 40-hex commit SHA (local reusable workflows are files in this repo).
    for (const text of [yaml, canary, gate]) {
      const usesLines = [...text.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)].map((m) => m[1]);
      expect(usesLines.length).toBeGreaterThan(0);
      for (const actionRef of usesLines) {
        if (actionRef.startsWith("./.github/workflows/")) continue;
        expect(actionRef, `action ${actionRef} must be pinned to a 40-hex SHA`).toMatch(/^[^@]+@[0-9a-f]{40}$/);
      }
    }

    // `report:` job depends on both `compat` and `real-cli` and wires REAL_CLI_REPORT_PATH.
    const reportMatch = yaml.match(/\n {2}report:\n([\s\S]*)$/);
    expect(reportMatch, "report job must exist").not.toBeNull();
    const reportBlock = reportMatch![1];
    expect(reportBlock).toMatch(/needs:\s*\[compat,\s*real-cli\]/);
    expect(reportBlock).toContain("name: real-cli-report");
    expect(reportBlock).toMatch(/REAL_CLI_REPORT_PATH:\s*\$\{\{\s*runner\.temp\s*\}\}\/real-cli-report\/real-cli-report\.json/);
    expect(reportBlock).toMatch(/EXPECTED_REAL_CLI_AGENTS:\s*"claude,codex,pi,agy"/);
  });
});
