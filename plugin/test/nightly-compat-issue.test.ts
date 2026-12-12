import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  EXPECTED_SUITES,
  findTrackingIssue,
  formatIssueBody,
  ISSUE_MARKER,
  ISSUE_TITLE,
  isReportPassing,
  loadMatrixReports,
  type MatrixCompatReport,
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
    expect(yaml).toContain("node scripts/read-compat.mjs herdrCore.version");
    expect(yaml).toContain("node scripts/read-compat.mjs herdrCore.linuxX64Sha256");
    expect(yaml).toContain("node scripts/read-compat.mjs rex.commit");
    expect(yaml).toContain("node scripts/read-compat.mjs rex.linuxAmd64Sha256");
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
});
