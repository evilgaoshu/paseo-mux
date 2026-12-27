import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildScenarioSpecs,
  buildSequenceSpecs,
} from "../../scripts/capture-tui-fixtures.mjs";
import {
  formatSummaryTable,
  mergeInstallMeta,
  parseArgs as parseCheckArgs,
} from "../../scripts/nightly-real-cli-check.mjs";
import {
  evaluateCapturedDirectory,
  evaluateSequenceFixture,
  evaluateStaticFixture,
  formatCompactDiffSummary,
  parseCanaryVitestJson,
  REAL_CLI_AGENTS,
  type ParsedCanaryResults,
  type RealCliAgentId,
  type SequenceScenarioEvalSpec,
  type StaticScenarioEvalSpec,
} from "./support/real-cli-tui-eval.js";
import { TUI_FIXTURES_DIR } from "./support/tui-replay.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "pmx-eval-test-"): Promise<string> {
  const dir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

async function copyCheckedInFixturesToTemp(): Promise<string> {
  const dir = await makeTempDir("pmx-eval-fixtures-");
  await fsp.cp(TUI_FIXTURES_DIR, dir, { recursive: true });
  return dir;
}

function makeAllPassCanary(agents: readonly RealCliAgentId[] = REAL_CLI_AGENTS): ParsedCanaryResults {
  const agentMap = {} as ParsedCanaryResults["agents"];
  for (const agent of REAL_CLI_AGENTS) {
    agentMap[agent] = agents.includes(agent) ? { status: "pass" } : { status: "untested" };
  }
  return {
    agents: agentMap,
    pluginLogs: { status: "pass" },
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("real-cli-tui-eval parser evaluation", () => {
  it("evaluates all checked-in isolated fixtures cleanly with zero failures and zero text drift", async () => {
    const capturedDir = await copyCheckedInFixturesToTemp();
    const report = await evaluateCapturedDirectory({
      capturedDir,
      baselineDir: TUI_FIXTURES_DIR,
      isolatedOnly: true,
      canaryResults: makeAllPassCanary(),
      paseoVersion: "0.20.0",
    });

    expect(report.schemaVersion).toBe(1);
    expect(report.isolatedOnly).toBe(true);
    expect(report.ok).toBe(true);
    expect(report.pluginLogs?.status).toBe("pass");
    expect(report.agents.map((a) => a.agent)).toEqual(["claude", "codex", "pi", "agy"]);

    for (const agent of report.agents) {
      expect(agent.status, `${agent.agent}: ${JSON.stringify(agent.scenarios.filter((s) => s.status !== "pass"))}`).toBe("pass");
      expect(agent.installStatus).toBe("installed");
      expect(agent.summary.failed).toBe(0);
      expect(agent.summary.untested).toBe(0);
      expect(agent.summary.passed).toBeGreaterThan(0);
      expect(agent.summary.textDriftCount).toBe(0);
    }
  });

  it("passes when text/layout changes non-structurally while parsers still recognize the screen (textDrift is strictly informational)", async () => {
    const capturedDir = await copyCheckedInFixturesToTemp();
    const claudeTrustPath = path.join(capturedDir, "claude", "trust-prompt.screen.txt");
    const original = await fsp.readFile(claudeTrustPath, "utf8");
    // Change non-structural explanatory copy while keeping the workspace-trust question & options intact.
    const tweaked = `${original.trimEnd()}\n   Updated upstream notice: new branding footer line\n`;
    await fsp.writeFile(claudeTrustPath, tweaked, "utf8");

    const report = await evaluateCapturedDirectory({
      capturedDir,
      baselineDir: TUI_FIXTURES_DIR,
      agents: ["claude"],
      isolatedOnly: true,
      canaryResults: makeAllPassCanary(["claude"]),
    });

    expect(report.ok).toBe(true);
    const claude = report.agents[0]!;
    expect(claude.status).toBe("pass");
    expect(claude.summary.failed).toBe(0);
    expect(claude.summary.textDriftCount).toBe(1);

    const trustResult = claude.scenarios.find((s) => s.scenario === "trust-prompt" && s.kind === "static");
    expect(trustResult).toBeDefined();
    expect(trustResult!.status).toBe("pass");
    expect(trustResult!.failures).toEqual([]);
    expect(trustResult!.textDrift?.changed).toBe(true);
    expect(trustResult!.textDrift?.changedLines).toBeGreaterThan(0);
    expect(trustResult!.textDrift?.summary.split("\n").length).toBeLessThanOrEqual(12);
    expect(trustResult!.textDrift?.summary).toContain("Updated upstream notice");
  });

  it("fails with specific parser errors when trust dialog options/cursor or input box / slash popup are broken", async () => {
    const capturedDir = await copyCheckedInFixturesToTemp();

    // 1. Corrupt Claude workspace-trust dialog options/cursor.
    const trustPath = path.join(capturedDir, "claude", "trust-prompt.screen.txt");
    const trustOrig = await fsp.readFile(trustPath, "utf8");
    const brokenTrust = trustOrig
      .replace("❯ No, exit", "  Maybe later")
      .replace("Yes, I trust this folder", "Continue somewhere else");
    await fsp.writeFile(trustPath, brokenTrust, "utf8");

    // 2. Corrupt Claude slash-filtered popup so it is no longer recognized as a slash completion menu.
    const slashPath = path.join(capturedDir, "claude", "input-slash-filtered.screen.txt");
    await fsp.writeFile(slashPath, "plain unstructured output without prompt box or menu\n", "utf8");

    const report = await evaluateCapturedDirectory({
      capturedDir,
      baselineDir: TUI_FIXTURES_DIR,
      agents: ["claude"],
      isolatedOnly: true,
      canaryResults: makeAllPassCanary(["claude"]),
    });

    expect(report.ok).toBe(false);
    const claude = report.agents[0]!;
    expect(claude.status).toBe("fail");
    expect(claude.summary.failed).toBeGreaterThanOrEqual(2);

    const trustResult = claude.scenarios.find((s) => s.scenario === "trust-prompt" && s.kind === "static");
    expect(trustResult?.status).toBe("fail");
    expect(trustResult?.failures.join("\n")).toMatch(/workspace_trust|parseDialog|highlight/i);

    const slashResult = claude.scenarios.find((s) => s.scenario === "input-slash-filtered" && s.kind === "static");
    expect(slashResult?.status).toBe("fail");
    expect(slashResult?.failures.join("\n")).toMatch(/parseInputBox kind mismatch/i);
    expect(slashResult?.failures.join("\n")).toMatch(/verifyPastedInput/i);
  });

  it("fails evaluateStaticFixture if a dialog is unexpectedly recognized when expectedDialog is false", () => {
    const trustScreen = fs.readFileSync(path.join(TUI_FIXTURES_DIR, "codex", "trust-prompt.screen.txt"), "utf8");
    const res = evaluateStaticFixture({
      spec: {
        agent: "codex",
        scenario: "idle",
        expectedStatus: "blocked",
        expectedDialog: false,
        isolatedConfig: true,
      },
      screenText: trustScreen,
      meta: { captureArgs: ["capture-pane", "-p"] },
    });
    expect(res.status).toBe("fail");
    expect(res.failures.join("\n")).toContain("unexpected approval dialog recognized");
  });

  it("marks missing screen or manifest capture timeout error as untested (NOT fail) and report.ok === false", async () => {
    const capturedDir = await copyCheckedInFixturesToTemp();

    // Simulate a capture timeout for codex/trust-prompt and a missing file for codex/idle.
    const manifestPath = path.join(capturedDir, "manifest.json");
    const manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
    manifest.errors = [
      {
        agent: "codex",
        scenario: "trust-prompt",
        kind: "static",
        reason: "capture_failed",
        message: "Timed out waiting for Codex trust prompt after 12000ms",
      },
    ];
    await fsp.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    await fsp.rm(path.join(capturedDir, "codex", "idle.screen.txt"));

    const report = await evaluateCapturedDirectory({
      capturedDir,
      baselineDir: TUI_FIXTURES_DIR,
      agents: ["codex"],
      isolatedOnly: true,
      canaryResults: makeAllPassCanary(["codex"]),
    });

    expect(report.ok).toBe(false);
    const codex = report.agents[0]!;
    expect(codex.status).toBe("untested");
    expect(codex.summary.failed).toBe(0);
    expect(codex.summary.untested).toBe(2);

    const trust = codex.scenarios.find((s) => s.scenario === "trust-prompt" && s.kind === "static");
    expect(trust?.status).toBe("untested");
    expect(trust?.failures).toEqual([]);
    expect(trust?.untestedReason).toContain("capture_failed");
    expect(trust?.untestedReason).toContain("Timed out");

    const idle = codex.scenarios.find((s) => s.scenario === "idle" && s.kind === "static");
    expect(idle?.status).toBe("untested");
    expect(idle?.failures).toEqual([]);
    expect(idle?.untestedReason).toContain("missing");
  });

  it("does not expect scenarios that the default capture run skips because they need an older CLI", async () => {
    const skipped = buildScenarioSpecs(["claude"]).filter((spec) => spec.onlyWhenNamed);
    expect(skipped.map((spec) => spec.scenario)).toEqual(["slash-resume-v2.1.332-78x24"]);

    const capturedDir = await copyCheckedInFixturesToTemp();
    for (const { scenario } of skipped) {
      await fsp.rm(path.join(capturedDir, "claude", `${scenario}.screen.txt`));
      await fsp.rm(path.join(capturedDir, "claude", `${scenario}.meta.json`));
    }
    const report = await evaluateCapturedDirectory({
      capturedDir,
      baselineDir: TUI_FIXTURES_DIR,
      agents: ["claude"],
      isolatedOnly: true,
      canaryResults: makeAllPassCanary(["claude"]),
    });
    const claude = report.agents[0]!;
    expect(claude.scenarios.filter((s) => s.status !== "pass")).toEqual([]);
    expect(claude.scenarios.some((s) => s.scenario === "slash-resume-60x20")).toBe(true);
    expect(report.ok).toBe(true);
  });

  it("marks unavailable or install_failed CLIs as untested without affecting other agents", async () => {
    const capturedDir = await copyCheckedInFixturesToTemp();

    const report = await evaluateCapturedDirectory({
      capturedDir,
      baselineDir: TUI_FIXTURES_DIR,
      agents: ["claude", "codex", "pi", "agy"],
      isolatedOnly: true,
      installMeta: {
        claude: { installStatus: "installed", version: "2.1.345 (Claude Code)" },
        codex: { installStatus: "installed", version: "codex-cli 0.174.0" },
        pi: { installStatus: "install_failed", version: null, installError: "npm ERR! 503 Service Unavailable" },
        agy: { installStatus: "missing", version: null },
      },
      canaryResults: makeAllPassCanary(["claude", "codex"]),
    });

    expect(report.ok).toBe(false);
    const byAgent = new Map(report.agents.map((a) => [a.agent, a]));

    expect(byAgent.get("claude")?.status).toBe("pass");
    expect(byAgent.get("codex")?.status).toBe("pass");

    const pi = byAgent.get("pi")!;
    expect(pi.status).toBe("untested");
    expect(pi.installStatus).toBe("install_failed");
    expect(pi.installError).toContain("503");
    expect(pi.canary.status).toBe("untested");
    expect(pi.scenarios.every((s) => s.status === "untested")).toBe(true);
    expect(pi.summary.failed).toBe(0);

    const agy = byAgent.get("agy")!;
    expect(agy.status).toBe("untested");
    expect(agy.installStatus).toBe("missing");
    expect(agy.scenarios.every((s) => s.status === "untested")).toBe(true);
  });

  it("handles mixed multi-agent outcomes independently (pass+drift, fail, pass, untested)", async () => {
    const capturedDir = await copyCheckedInFixturesToTemp();

    // claude: pass + informational text drift
    const claudeIdlePath = path.join(capturedDir, "claude", "idle.screen.txt");
    const claudeIdle = await fsp.readFile(claudeIdlePath, "utf8");
    await fsp.writeFile(claudeIdlePath, `Banner vNext Announcement\n${claudeIdle}`, "utf8");

    // codex: parser failure on input-draft
    const codexDraftPath = path.join(capturedDir, "codex", "input-draft.screen.txt");
    await fsp.writeFile(codexDraftPath, "completely unrecognizable codex screen\n", "utf8");

    // pi: clean pass (untouched)
    // agy: untested via install_failed
    const report = await evaluateCapturedDirectory({
      capturedDir,
      baselineDir: TUI_FIXTURES_DIR,
      agents: ["claude", "codex", "pi", "agy"],
      isolatedOnly: true,
      installMeta: {
        claude: { installStatus: "installed", version: "2.1.400 (Claude Code)" },
        codex: { installStatus: "installed", version: "codex-cli 0.180.0" },
        pi: { installStatus: "installed", version: "1.9.0" },
        agy: { installStatus: "install_failed", version: null, installError: "curl exit 22" },
      },
      canaryResults: makeAllPassCanary(["claude", "codex", "pi"]),
    });

    expect(report.ok).toBe(false);
    const byAgent = new Map(report.agents.map((a) => [a.agent, a]));

    const claude = byAgent.get("claude")!;
    expect(claude.status).toBe("pass");
    expect(claude.summary.textDriftCount).toBe(1);
    expect(claude.summary.failed).toBe(0);

    const codex = byAgent.get("codex")!;
    expect(codex.status).toBe("fail");
    expect(codex.summary.failed).toBeGreaterThanOrEqual(1);

    const pi = byAgent.get("pi")!;
    expect(pi.status).toBe("pass");
    expect(pi.summary.textDriftCount).toBe(0);
    expect(pi.summary.failed).toBe(0);

    const agy = byAgent.get("agy")!;
    expect(agy.status).toBe("untested");
    expect(agy.summary.failed).toBe(0);
    expect(agy.summary.untested).toBeGreaterThan(0);
  });

  it("evaluates sequence replay (allow, deny, nav_key_stability) for both passing and corrupted step copies", async () => {
    const capturedDir = await copyCheckedInFixturesToTemp();
    const allSeqSpecs: SequenceScenarioEvalSpec[] = buildSequenceSpecs(["claude", "codex", "pi", "agy"], false);

    // 1. Passing allow & deny sequences + informational text drift on a non-structural line.
    const claudeAllowSpec = allSeqSpecs.find((s) => s.agent === "claude" && s.scenario === "trust-prompt-allow")!;
    expect(claudeAllowSpec.expectedReplay?.kind).toBe("approval");

    const step0Path = path.join(capturedDir, "claude", "trust-prompt-allow.00-initial.screen.txt");
    const step0Orig = await fsp.readFile(step0Path, "utf8");
    await fsp.writeFile(step0Path, `Informational header banner\n${step0Orig}`, "utf8");

    const allowWithDrift = await evaluateSequenceFixture({
      spec: claudeAllowSpec,
      capturedDir,
      baselineDir: TUI_FIXTURES_DIR,
    });
    expect(allowWithDrift.status).toBe("pass");
    expect(allowWithDrift.failures).toEqual([]);
    expect(allowWithDrift.textDrift?.changed).toBe(true);
    expect(allowWithDrift.textDrift?.changedLines).toBe(1);

    // 2. Corrupted Claude allow step 1: cursor stays stuck on "No, exit" -> replay must fail closed!
    const step1Path = path.join(capturedDir, "claude", "trust-prompt-allow.01-after-down.screen.txt");
    await fsp.writeFile(step1Path, step0Orig, "utf8");
    const brokenAllow = await evaluateSequenceFixture({
      spec: claudeAllowSpec,
      capturedDir,
      baselineDir: TUI_FIXTURES_DIR,
    });
    expect(brokenAllow.status).toBe("fail");
    expect(brokenAllow.failures.join("\n")).toMatch(/did not resolve|unsafe_selection/i);

    // 3. Antigravity nav_key_stability: passes on clean copy, fails when nav step doesn't move highlight.
    const agyNavSpec = allSeqSpecs.find((s) => s.agent === "agy" && s.scenario === "trust-prompt-nav-deny")!;
    expect(agyNavSpec.expectedReplay?.kind).toBe("nav_key_stability");

    const agyPass = await evaluateSequenceFixture({
      spec: agyNavSpec,
      capturedDir,
      baselineDir: TUI_FIXTURES_DIR,
    });
    expect(agyPass.status).toBe("pass");
    expect(agyPass.failures).toEqual([]);

    const agyStep0 = await fsp.readFile(
      path.join(capturedDir, "agy", "trust-prompt-nav-deny.00-initial.screen.txt"),
      "utf8",
    );
    await fsp.writeFile(
      path.join(capturedDir, "agy", "trust-prompt-nav-deny.01-after-down.screen.txt"),
      agyStep0,
      "utf8",
    );
    const agyFail = await evaluateSequenceFixture({
      spec: agyNavSpec,
      capturedDir,
      baselineDir: TUI_FIXTURES_DIR,
    });
    expect(agyFail.status).toBe("fail");
    expect(agyFail.failures.join("\n")).toContain("did not change");
  });

  it("verifies static specs cover expectedInputBox and expectedVerifyPasted accurately", () => {
    const specs: StaticScenarioEvalSpec[] = buildScenarioSpecs(["claude", "codex"], false);
    const claudeSlashPopup = specs.find((s) => s.agent === "claude" && s.scenario === "input-slash-popup");
    expect(claudeSlashPopup?.expectedInputBox?.requireHighlightedSlash).toBe(true);
    const claudePasteBadge = specs.find((s) => s.agent === "claude" && s.scenario === "input-paste-badge");
    expect(claudePasteBadge?.expectedInputBox?.textPattern).toBeDefined();
    expect(claudePasteBadge?.expectedVerifyPasted?.ok).toBe(true);
  });

  it("caps formatCompactDiffSummary at 12 lines and strips ANSI codes", () => {
    const longDiff = Array.from({ length: 25 }, (_, i) => `\x1b[31m-line ${i}\x1b[0m`).join("\n");
    const summary = formatCompactDiffSummary(longDiff);
    const lines = summary.split("\n");
    expect(lines.length).toBe(12);
    expect(summary).not.toContain("\x1b[");
    expect(lines[11]).toContain("+14 more line(s)");
  });
});

describe("parseCanaryVitestJson", () => {
  it("maps passed, failed, skipped, and pending Vitest assertions accurately", () => {
    const payload = {
      success: false,
      testResults: [
        {
          name: "test/real-cli-canary.integration.ts",
          status: "failed",
          assertionResults: [
            {
              title: "Claude Code canary: detects workspace-trust approval",
              status: "passed",
              failureMessages: [],
            },
            {
              title: "Codex canary: cold-start process identification",
              status: "failed",
              failureMessages: ["AssertionError: expected '' to match /^›/m\n  at test/real-cli-canary.integration.ts:508"],
            },
            {
              title: "Pi canary: installs companion into isolated sandbox",
              status: "skipped",
              failureMessages: [],
            },
            {
              title: "Antigravity (agy) canary: cold-start process identification",
              status: "pending",
              failureMessages: [],
            },
            {
              title: "reports zero uncaught plugin errors in canary daemon logs",
              status: "passed",
              failureMessages: [],
            },
          ],
        },
      ],
    };

    const parsed = parseCanaryVitestJson(payload);
    expect(parsed.agents.claude).toEqual({ status: "pass" });
    expect(parsed.agents.codex.status).toBe("fail");
    expect(parsed.agents.codex.message).toContain("AssertionError");
    expect(parsed.agents.pi).toEqual({ status: "untested", message: "Canary test skipped" });
    expect(parsed.agents.agy).toEqual({ status: "untested", message: "Canary test pending" });
    expect(parsed.pluginLogs).toEqual({ status: "pass" });
  });

  it("maps daemon startup (beforeAll) failure with zero assertionResults to fail cleanly", () => {
    const payload = {
      success: false,
      testResults: [
        {
          name: "test/real-cli-canary.integration.ts",
          status: "failed",
          message: "Error: paseo daemon exited early (code=1 signal=null)",
          assertionResults: [],
        },
      ],
    };

    const parsed = parseCanaryVitestJson(payload);
    for (const agent of REAL_CLI_AGENTS) {
      expect(parsed.agents[agent].status).toBe("fail");
      expect(parsed.agents[agent].message).toContain("paseo daemon exited early");
    }
    expect(parsed.pluginLogs.status).toBe("fail");
    expect(parsed.pluginLogs.message).toContain("paseo daemon exited early");
  });

  it("maps missing/null Vitest JSON payload to untested", () => {
    const parsed = parseCanaryVitestJson(null);
    for (const agent of REAL_CLI_AGENTS) {
      expect(parsed.agents[agent].status).toBe("untested");
    }
    expect(parsed.pluginLogs.status).toBe("untested");
  });
});

describe("nightly-real-cli-check script helpers", () => {
  it("parses CLI flags cleanly and rejects unknown flags or agents", () => {
    expect(parseCheckArgs([])).toMatchObject({
      agents: ["claude", "codex", "pi", "agy"],
      skipCanary: false,
      installMetaPath: null,
      reportOutPath: null,
      artifactsDir: null,
      artifactName: "real-cli-captured-screens",
      help: false,
    });
    expect(
      parseCheckArgs([
        "--agents",
        "claude,codex",
        "--skip-canary",
        "--install-meta",
        "/tmp/meta.json",
        "--report-out",
        "/tmp/report.json",
        "--artifacts-dir",
        "/tmp/art",
        "--artifact-name",
        "custom-art",
      ]),
    ).toMatchObject({
      agents: ["claude", "codex"],
      skipCanary: true,
      installMetaPath: path.resolve("/tmp/meta.json"),
      reportOutPath: path.resolve("/tmp/report.json"),
      artifactsDir: path.resolve("/tmp/art"),
      artifactName: "custom-art",
    });
    expect(() => parseCheckArgs(["--agents", "bogus"])).toThrow(/Unsupported agent/);
    expect(() => parseCheckArgs(["--include-prompts"])).toThrow(/Unknown argument/);
  });

  it("merges top-level and nested install-meta payloads with live version probes", () => {
    const merged = mergeInstallMeta(
      ["claude", "codex", "pi", "agy"],
      {
        claude: { installStatus: "installed", version: "2.1.345" },
        pi: { installStatus: "install_failed", version: null, installError: "network timeout" },
      },
      {
        claude: "2.1.345 (Claude Code)",
        codex: "codex-cli 0.174.0",
        pi: null,
        agy: null,
      },
    );
    expect(merged.claude).toEqual({ installStatus: "installed", version: "2.1.345 (Claude Code)" });
    expect(merged.codex).toEqual({ installStatus: "installed", version: "codex-cli 0.174.0" });
    expect(merged.pi).toEqual({
      installStatus: "install_failed",
      version: null,
      installError: "network timeout",
    });
    expect(merged.agy).toEqual({ installStatus: "missing", version: null });
  });

  it("formats a readable stdout summary table", () => {
    const table = formatSummaryTable({
      schemaVersion: 1,
      generatedAt: "2026-12-13T00:00:00.000Z",
      platform: "linux-x64",
      nodeVersion: "v24.0.0",
      tmuxVersion: "tmux 3.4",
      paseoVersion: "0.20.0",
      artifactName: "real-cli-captured-screens",
      isolatedOnly: true,
      pluginLogs: { status: "pass" },
      agents: [
        {
          agent: "claude",
          version: "2.1.345",
          installStatus: "installed",
          status: "pass",
          canary: { status: "pass" },
          scenarios: [],
          summary: { passed: 20, failed: 0, untested: 0, textDriftCount: 2 },
        },
      ],
      ok: true,
    });
    expect(table).toContain("Overall: PASS");
    expect(table).toContain("claude");
    expect(table).toContain("20/0/0");
  });
});
