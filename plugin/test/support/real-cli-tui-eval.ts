import fs from "node:fs";
import path from "node:path";
import {
  buildScenarioSpecs,
  buildSequenceSpecs,
  diffFixtureScreens,
  diffFixtureSequences,
} from "../../../scripts/capture-tui-fixtures.mjs";
import type { AgentStatus } from "../../server/backend/protocol.js";
import { stripAnsi } from "../../server/backend/shell-quote.js";
import { parseInputBox } from "../../server/harness/prompt-guard-parsers.js";
import { verifyPastedInput } from "../../server/harness/prompt-guard-verify.js";
import type {
  GuardedPromptHarnessId,
  PastedInputFailureReason,
} from "../../server/harness/prompt-guards.js";
import { parseDialog } from "../../server/harness/tui-approval-dialog.js";
import { detectTmuxScreenStatus } from "../../server/tmux/detect.js";
import {
  createDeterministicTuiReplayDriver,
  HARNESS_LABELS,
  loadRecordedTuiSequence,
  sequenceToReplayScript,
  type StaticFixtureMeta,
} from "./tui-replay.js";

export type RealCliAgentId = "claude" | "codex" | "pi" | "agy";

export const REAL_CLI_AGENTS: readonly RealCliAgentId[] = ["claude", "codex", "pi", "agy"];

export interface RealCliTextDrift {
  changed: boolean;
  /** Changed normalized lines for static fixtures, or changed steps for sequences. */
  changedLines: number;
  /** Compact redacted diff snippet (<= 12 lines). */
  summary: string;
}

export interface RealCliScenarioResult {
  scenario: string;
  kind: "static" | "sequence";
  status: "pass" | "fail" | "untested";
  failures: string[];
  untestedReason?: string;
  textDrift?: RealCliTextDrift;
}

export interface RealCliCanaryResult {
  status: "pass" | "fail" | "untested";
  message?: string;
}

export interface RealCliAgentReport {
  agent: RealCliAgentId;
  version: string | null;
  installStatus: "installed" | "missing" | "install_failed";
  installError?: string;
  status: "pass" | "fail" | "untested";
  canary: RealCliCanaryResult;
  scenarios: RealCliScenarioResult[];
  summary: { passed: number; failed: number; untested: number; textDriftCount: number };
}

export interface RealCliNightlyReport {
  schemaVersion: 1;
  generatedAt: string;
  platform: string;
  nodeVersion: string;
  tmuxVersion: string;
  paseoVersion: string;
  artifactName: string;
  isolatedOnly: boolean;
  pluginLogs?: { status: "pass" | "fail" | "untested"; message?: string };
  agents: RealCliAgentReport[];
  ok: boolean;
}

export interface ExpectedInputBoxSpec {
  kind: "empty" | "draft" | "completion_menu" | "bash_mode" | "unknown";
  menuKind?: "slash" | "mention" | "other";
  text?: string;
  textPattern?: string | RegExp;
  requireHighlightedSlash?: boolean;
  highlightedSlashIncludes?: string;
  alsoCheckStripped?: boolean;
}

export interface ExpectedVerifyPastedSpec {
  text: string;
  ok: boolean;
  reason?: PastedInputFailureReason;
  stripAnsi: boolean;
  preBoxText?: string;
}

export interface StaticScenarioEvalSpec {
  agent: RealCliAgentId;
  scenario: string;
  expectedStatus: AgentStatus;
  expectedDialog: boolean;
  expectedDialogKind?: "workspace_trust" | "tool_approval";
  expectedDialogInitialHighlight?: "allow" | "deny";
  expectedInputBox?: ExpectedInputBoxSpec;
  expectedVerifyPasted?: ExpectedVerifyPastedSpec;
  isolatedConfig: boolean;
  onlyWhenNamed?: boolean;
  captureAnsi?: boolean;
}

export type SequenceExpectedReplay =
  | {
      kind: "approval";
      decision: "allow" | "deny";
      expectedOutcome: "approved" | "denied";
      expectedOptionScope: "persistent" | "once" | "deny";
      expectedSentKeys?: readonly (readonly string[])[];
      expectedFinalStatus?: "idle" | "blocked";
    }
  | {
      kind: "nav_key_stability";
      navStepIndices: readonly number[];
    };

export interface SequenceScenarioEvalSpec {
  agent: RealCliAgentId;
  scenario: string;
  isolatedConfig: boolean;
  expectedReplay?: SequenceExpectedReplay;
}

export interface InstallMetaAgentEntry {
  installStatus?: "installed" | "missing" | "install_failed";
  status?: "installed" | "missing" | "install_failed";
  version?: string | null;
  installError?: string;
  error?: string;
}

export interface InstallMetaPayload {
  agents?: Partial<Record<RealCliAgentId, InstallMetaAgentEntry>>;
  claude?: InstallMetaAgentEntry;
  codex?: InstallMetaAgentEntry;
  pi?: InstallMetaAgentEntry;
  agy?: InstallMetaAgentEntry;
  paseoVersion?: string;
  tmuxVersion?: string;
  artifactName?: string;
  isolatedOnly?: boolean;
  skipCanary?: boolean;
  requestedAgents?: readonly RealCliAgentId[];
}

export interface CapturedManifestError {
  agent: string;
  scenario: string;
  kind: "static" | "sequence";
  reason: "cli_missing" | "capture_failed";
  message: string;
}

export interface CapturedManifest {
  schemaVersion?: number;
  tmuxVersion?: string;
  cliVersions?: Record<string, string | null>;
  fixtures?: Array<{
    agent: string;
    scenario: string;
    screenFile: string;
    metaFile: string;
    expectedStatus?: string;
    expectedDialog?: boolean;
    cliVersion?: string | null;
  }>;
  sequences?: Array<{
    agent: string;
    scenario: string;
    metaFile: string;
    stepCount?: number;
    cliVersion?: string | null;
  }>;
  errors?: CapturedManifestError[];
}

export interface ParsedCanaryResults {
  agents: Record<RealCliAgentId, RealCliCanaryResult>;
  pluginLogs: { status: "pass" | "fail" | "untested"; message?: string };
}

export interface EvaluateCapturedDirectoryOptions {
  capturedDir: string;
  baselineDir?: string;
  agents?: readonly RealCliAgentId[];
  isolatedOnly?: boolean;
  includePrompts?: boolean;
  installMeta?: InstallMetaPayload | null;
  canaryJson?: unknown;
  canaryResults?: ParsedCanaryResults;
  skipCanary?: boolean;
  artifactName?: string;
  paseoVersion?: string;
  tmuxVersion?: string;
  platform?: string;
  nodeVersion?: string;
  generatedAt?: string;
}

const MAX_DIFF_SUMMARY_LINES = 12;
const MAX_MESSAGE_CHARS = 400;

function isGuardedPromptHarness(agent: RealCliAgentId): agent is GuardedPromptHarnessId {
  return agent === "claude" || agent === "codex" || agent === "agy";
}

function compactMessage(raw: string, maxChars = MAX_MESSAGE_CHARS): string {
  const cleaned = stripAnsi(raw).replace(/\r\n?/g, "\n").trim();
  if (!cleaned) return "";
  const firstLines = cleaned
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)
    .slice(0, 4)
    .join(" | ");
  if (firstLines.length <= maxChars) return firstLines;
  return `${firstLines.slice(0, maxChars - 1)}…`;
}

/** Trim a diff snippet to at most `maxLines` non-empty plain lines (default 12). */
export function formatCompactDiffSummary(diffText: string, maxLines = MAX_DIFF_SUMMARY_LINES): string {
  const lines = stripAnsi(diffText)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((line) => line.length > 0);
  if (lines.length === 0) return "";
  if (lines.length <= maxLines) return lines.join("\n");
  const keep = Math.max(1, maxLines - 1);
  const remaining = lines.length - keep;
  return [...lines.slice(0, keep), `... (+${remaining} more line(s))`].join("\n");
}

/**
 * Evaluate a single captured static TUI screen against the plugin's real parsers
 * (`detectTmuxScreenStatus`, `parseDialog`, `parseInputBox`, `verifyPastedInput`).
 *
 * Text drift against `baselineScreenText` is strictly informational and NEVER fails the scenario.
 */
export function evaluateStaticFixture(params: {
  spec: StaticScenarioEvalSpec;
  screenText: string;
  meta: Pick<StaticFixtureMeta, "captureArgs">;
  baselineScreenText?: string;
}): RealCliScenarioResult {
  const { spec, screenText, meta, baselineScreenText } = params;
  const failures: string[] = [];
  const captureArgs = Array.isArray(meta.captureArgs) ? meta.captureArgs : [];
  const capturedWithAnsi = captureArgs.includes("-e");
  const visibleScreen = capturedWithAnsi ? stripAnsi(screenText) : screenText;

  // 1. Screen status classification (mirrors tmux snapshot `capture-pane -p`).
  const actualStatus = detectTmuxScreenStatus(spec.agent, visibleScreen);
  if (actualStatus !== spec.expectedStatus) {
    failures.push(`status mismatch: expected "${spec.expectedStatus}", got "${actualStatus}"`);
  }

  // 2. Approval / trust dialog recognition (both positive and negative assertions).
  const dialog = parseDialog(visibleScreen, HARNESS_LABELS[spec.agent], spec.agent);
  if (spec.expectedDialog) {
    if (!dialog?.key) {
      failures.push(
        `expected approval dialog, but parseDialog returned no recognized key (title="${dialog?.title ?? ""}")`,
      );
    } else if (spec.expectedDialogKind === "workspace_trust") {
      const actionableTrust = dialog.options.filter((opt) => opt.workspaceTrust === true && !opt.readOnly);
      if (actionableTrust.length === 0) {
        failures.push(
          `workspace_trust dialog missing actionable workspaceTrust option (options=${JSON.stringify(
            dialog.options.map((o) => ({
              label: o.label,
              scope: o.scope,
              workspaceTrust: o.workspaceTrust ?? false,
              readOnly: o.readOnly,
            })),
          )})`,
        );
      }
      const denyOptions = dialog.options.filter((opt) => opt.scope === "deny");
      if (denyOptions.length === 0) {
        failures.push("workspace_trust dialog missing deny option");
      }
      if (spec.expectedDialogInitialHighlight === "allow") {
        if (dialog.highlightedOption?.workspaceTrust !== true || dialog.highlightedOption.readOnly) {
          failures.push(
            `workspace_trust initial highlight mismatch: expected actionable workspaceTrust option, got ${JSON.stringify(
              dialog.highlightedOption,
            )}`,
          );
        }
      } else if (spec.expectedDialogInitialHighlight === "deny") {
        if (dialog.highlightedOption?.scope !== "deny") {
          failures.push(
            `workspace_trust initial highlight mismatch: expected deny option, got ${JSON.stringify(
              dialog.highlightedOption,
            )}`,
          );
        }
      }
    } else if (spec.expectedDialogKind === "tool_approval") {
      const actionableOnce = dialog.options.filter((opt) => opt.scope === "once" && !opt.readOnly);
      if (actionableOnce.length === 0) {
        failures.push("tool_approval dialog missing actionable one-time allow option");
      }
      const denyOptions = dialog.options.filter((opt) => opt.scope === "deny");
      if (denyOptions.length === 0) {
        failures.push("tool_approval dialog missing deny option");
      }
      if (spec.expectedDialogInitialHighlight === "allow") {
        if (dialog.highlightedOption?.scope !== "once" || dialog.highlightedOption.readOnly) {
          failures.push(
            `tool_approval initial highlight mismatch: expected one-time allow option, got ${JSON.stringify(
              dialog.highlightedOption,
            )}`,
          );
        }
      } else if (spec.expectedDialogInitialHighlight === "deny") {
        if (dialog.highlightedOption?.scope !== "deny") {
          failures.push(
            `tool_approval initial highlight mismatch: expected deny option, got ${JSON.stringify(
              dialog.highlightedOption,
            )}`,
          );
        }
      }
    }
  } else if (dialog && dialog.key !== null) {
    failures.push(`unexpected approval dialog recognized (title="${dialog.title}", key=${JSON.stringify(dialog.key)})`);
  }

  // 3. Prompt input-box recognition (`parseInputBox`).
  if (spec.expectedInputBox) {
    if (!isGuardedPromptHarness(spec.agent)) {
      failures.push(`parseInputBox is not supported for agent "${spec.agent}"`);
    } else {
      const expected = spec.expectedInputBox;
      const inputScreen = capturedWithAnsi ? screenText : visibleScreen;
      const parsed = parseInputBox(spec.agent, inputScreen);

      if (parsed.kind !== expected.kind) {
        failures.push(`parseInputBox kind mismatch: expected "${expected.kind}", got "${parsed.kind}"`);
      } else {
        if (expected.menuKind !== undefined) {
          const actualMenuKind = parsed.kind === "completion_menu" ? parsed.menuKind : undefined;
          if (actualMenuKind !== expected.menuKind) {
            failures.push(
              `parseInputBox menuKind mismatch: expected "${expected.menuKind}", got "${String(actualMenuKind)}"`,
            );
          }
        }
        if (expected.text !== undefined) {
          const actualText = "text" in parsed ? parsed.text : undefined;
          if (actualText !== expected.text) {
            failures.push(
              `parseInputBox text mismatch: expected ${JSON.stringify(expected.text)}, got ${JSON.stringify(actualText)}`,
            );
          }
        }
        if (expected.textPattern !== undefined) {
          const actualText = "text" in parsed ? parsed.text : "";
          const re =
            typeof expected.textPattern === "string" ? new RegExp(expected.textPattern) : expected.textPattern;
          if (!re.test(actualText)) {
            failures.push(
              `parseInputBox text ${JSON.stringify(actualText)} did not match pattern ${String(re)}`,
            );
          }
        }
        if (expected.requireHighlightedSlash) {
          const highlighted = parsed.kind === "completion_menu" ? (parsed.highlightedSlashCommands ?? []) : [];
          if (highlighted.length === 0 || !highlighted.every((cmd) => cmd.startsWith("/"))) {
            failures.push(
              `parseInputBox expected non-empty highlightedSlashCommands starting with "/", got ${JSON.stringify(highlighted)}`,
            );
          }
        }
        if (expected.highlightedSlashIncludes !== undefined) {
          const highlighted = parsed.kind === "completion_menu" ? (parsed.highlightedSlashCommands ?? []) : [];
          if (!highlighted.includes(expected.highlightedSlashIncludes)) {
            failures.push(
              `parseInputBox highlightedSlashCommands ${JSON.stringify(highlighted)} did not include ${JSON.stringify(expected.highlightedSlashIncludes)}`,
            );
          }
        }
      }

      if (expected.alsoCheckStripped) {
        const strippedParsed = parseInputBox(spec.agent, visibleScreen);
        if (strippedParsed.kind !== expected.kind) {
          failures.push(
            `parseInputBox (ANSI-stripped) kind mismatch: expected "${expected.kind}", got "${strippedParsed.kind}"`,
          );
        }
      }
    }
  }

  // 4. Post-paste verification (`verifyPastedInput`).
  if (spec.expectedVerifyPasted) {
    if (!isGuardedPromptHarness(spec.agent)) {
      failures.push(`verifyPastedInput is not supported for agent "${spec.agent}"`);
    } else {
      const targetScreen = spec.expectedVerifyPasted.stripAnsi ? visibleScreen : screenText;
      const check = verifyPastedInput(
        spec.agent,
        targetScreen,
        spec.expectedVerifyPasted.text,
        spec.expectedVerifyPasted.preBoxText !== undefined ? { preBoxText: spec.expectedVerifyPasted.preBoxText } : undefined,
      );
      if (check.ok !== spec.expectedVerifyPasted.ok) {
        failures.push(
          `verifyPastedInput ok mismatch: expected ${String(spec.expectedVerifyPasted.ok)}, got ${JSON.stringify(check)}`,
        );
      } else if (
        !check.ok &&
        spec.expectedVerifyPasted.reason !== undefined &&
        check.reason !== spec.expectedVerifyPasted.reason
      ) {
        failures.push(
          `verifyPastedInput reason mismatch: expected "${spec.expectedVerifyPasted.reason}", got "${check.reason}"`,
        );
      }
    }
  }

  // 5. Informational text diff against checked-in baseline (NEVER fails).
  let textDrift: RealCliTextDrift | undefined;
  if (baselineScreenText !== undefined) {
    const diff = diffFixtureScreens(baselineScreenText, screenText, {
      label: `${spec.agent}/${spec.scenario}.screen.txt`,
    });
    if (!diff.normalizedIdentical) {
      textDrift = {
        changed: true,
        changedLines: diff.changedLines,
        summary: formatCompactDiffSummary(diff.diffText) || "(screen formatting/ANSI changed)",
      };
    } else {
      textDrift = {
        changed: false,
        changedLines: 0,
        summary: "",
      };
    }
  }

  return {
    scenario: spec.scenario,
    kind: "static",
    status: failures.length === 0 ? "pass" : "fail",
    failures,
    ...(textDrift ? { textDrift } : {}),
  };
}

/**
 * Evaluate a recorded interactive TUI sequence against the plugin's real parsers and deterministic
 * approval replay driver (`createDeterministicTuiReplayDriver`).
 *
 * Text drift against `baselineDir` is strictly informational and NEVER fails the scenario.
 */
export async function evaluateSequenceFixture(params: {
  spec: SequenceScenarioEvalSpec;
  capturedDir: string;
  baselineDir?: string;
}): Promise<RealCliScenarioResult> {
  const { spec, capturedDir, baselineDir } = params;
  const failures: string[] = [];

  const seq = loadRecordedTuiSequence(spec.agent, spec.scenario, capturedDir);
  if (seq.steps.length === 0) {
    return {
      scenario: spec.scenario,
      kind: "sequence",
      status: "fail",
      failures: ["sequence contains zero steps"],
    };
  }

  const useAnsi = Array.isArray(seq.meta.captureArgs) && seq.meta.captureArgs.includes("-e");
  const visibleSeq = useAnsi
    ? { ...seq, steps: seq.steps.map((step) => ({ ...step, screen: stripAnsi(step.screen) })) }
    : seq;

  // 1. Per-step status and dialog classification on every live (non-dead) frame.
  for (const step of visibleSeq.steps) {
    if (step.paneDead) continue;
    const actualStatus = detectTmuxScreenStatus(spec.agent, step.screen);
    if (actualStatus !== step.expectedStatus) {
      failures.push(
        `step ${step.index} (${step.label}) status mismatch: expected "${step.expectedStatus}", got "${actualStatus}"`,
      );
    }
    const dialog = parseDialog(step.screen, HARNESS_LABELS[spec.agent], spec.agent);
    if (step.expectedDialog && !dialog.key) {
      failures.push(
        `step ${step.index} (${step.label}) expected dialog, but parseDialog returned no recognized key`,
      );
    } else if (!step.expectedDialog && dialog.key !== null) {
      failures.push(
        `step ${step.index} (${step.label}) unexpected dialog recognized (title="${dialog.title}")`,
      );
    }
  }

  // 2. Deterministic replay / navigation key stability assertions.
  const expectedReplay = spec.expectedReplay;
  if (expectedReplay?.kind === "approval") {
    const driver = createDeterministicTuiReplayDriver(sequenceToReplayScript(visibleSeq));
    const snap = await driver.snap();
    if (snap.pending.length !== 1) {
      failures.push(`replay expected 1 pending approval, got ${snap.pending.length}`);
    } else {
      const resolved = await driver.resolve(snap.pending[0]!.id, expectedReplay.decision);
      if (resolved.type !== "resolved") {
        failures.push(
          `replay resolve("${expectedReplay.decision}") did not resolve: ${JSON.stringify(resolved)}`,
        );
      } else {
        if (resolved.outcome.outcome !== expectedReplay.expectedOutcome) {
          failures.push(
            `replay outcome mismatch: expected "${expectedReplay.expectedOutcome}", got "${resolved.outcome.outcome}"`,
          );
        }
        if (resolved.outcome.optionScope !== expectedReplay.expectedOptionScope) {
          failures.push(
            `replay optionScope mismatch: expected "${expectedReplay.expectedOptionScope}", got "${String(resolved.outcome.optionScope)}"`,
          );
        }
      }

      if (expectedReplay.expectedSentKeys !== undefined) {
        const expectedJson = JSON.stringify(expectedReplay.expectedSentKeys);
        const actualJson = JSON.stringify(driver.sentKeys);
        if (actualJson !== expectedJson) {
          failures.push(`replay sentKeys mismatch: expected ${expectedJson}, got ${actualJson}`);
        }
      }

      if (expectedReplay.expectedFinalStatus !== undefined) {
        const finalStep = visibleSeq.steps[visibleSeq.steps.length - 1];
        if (finalStep && !finalStep.paneDead) {
          if (driver.currentStatus !== expectedReplay.expectedFinalStatus) {
            failures.push(
              `replay final status mismatch: expected "${expectedReplay.expectedFinalStatus}", got "${driver.currentStatus}"`,
            );
          }
        }
      }
    }
  } else if (expectedReplay?.kind === "nav_key_stability") {
    let baselineKey: string | null = null;
    let firstIdx: number | null = null;
    let prevHighlighted: string | null = null;
    let prevIdx: number | null = null;

    for (const idx of expectedReplay.navStepIndices) {
      const step = visibleSeq.steps[idx];
      if (!step) {
        failures.push(
          `nav_key_stability step index ${idx} out of bounds (sequence has ${visibleSeq.steps.length} steps)`,
        );
        continue;
      }
      const dialog = parseDialog(step.screen, HARNESS_LABELS[spec.agent], spec.agent);
      if (!dialog.key) {
        failures.push(`nav_key_stability step ${idx} (${step.label}) has no recognized dialog key`);
      } else if (baselineKey === null) {
        baselineKey = dialog.key;
        firstIdx = idx;
      } else if (dialog.key !== baselineKey) {
        failures.push(
          `nav_key_stability step ${idx} (${step.label}) dialog key changed from step ${firstIdx}`,
        );
      }

      if (!dialog.highlighted) {
        failures.push(`nav_key_stability step ${idx} (${step.label}) has no highlighted option`);
      } else if (prevHighlighted !== null && dialog.highlighted === prevHighlighted) {
        failures.push(
          `nav_key_stability step ${idx} (${step.label}) highlighted option "${dialog.highlighted}" did not change from step ${prevIdx}`,
        );
      }
      prevHighlighted = dialog.highlighted;
      prevIdx = idx;
    }
  }

  // 3. Informational sequence diff against checked-in baseline (NEVER fails).
  let textDrift: RealCliTextDrift | undefined;
  if (baselineDir) {
    const baselineMetaPath = path.join(baselineDir, spec.agent, `${spec.scenario}.meta.json`);
    if (fs.existsSync(baselineMetaPath)) {
      try {
        const baselineSeq = loadRecordedTuiSequence(spec.agent, spec.scenario, baselineDir);
        const diff = diffFixtureSequences(baselineSeq.steps, seq.steps, {
          label: `${spec.agent}/${spec.scenario}`,
        });
        if (!diff.normalizedIdentical) {
          textDrift = {
            changed: true,
            changedLines: diff.changedSteps,
            summary: formatCompactDiffSummary(diff.diffText) || "(sequence screen changed)",
          };
        } else {
          textDrift = {
            changed: false,
            changedLines: 0,
            summary: "",
          };
        }
      } catch {
        // Baseline sequence unreadable or missing a step file; leave textDrift undefined.
      }
    }
  }

  return {
    scenario: spec.scenario,
    kind: "sequence",
    status: failures.length === 0 ? "pass" : "fail",
    failures,
    ...(textDrift ? { textDrift } : {}),
  };
}

interface VitestAssertionResult {
  title?: string;
  fullName?: string;
  status?: string;
  failureMessages?: string[];
}

interface VitestTestSuiteResult {
  name?: string;
  status?: string;
  message?: string;
  assertionResults?: VitestAssertionResult[];
}

interface VitestJsonReport {
  success?: boolean;
  testResults?: VitestTestSuiteResult[];
}

const CANARY_AGENT_PATTERNS: Record<RealCliAgentId, RegExp> = {
  claude: /\bclaude(?:\s+code)?\s+canary\b/i,
  codex: /\bcodex\s+canary\b/i,
  pi: /\bpi\s+canary\b/i,
  agy: /(?:antigravity|\bagy\b).*canary\b/i,
};

const PLUGIN_LOGS_PATTERN = /reports zero uncaught plugin errors/i;

function mapVitestAssertion(assertion: VitestAssertionResult, suiteFailureMsg: string): RealCliCanaryResult {
  const status = (assertion.status ?? "").toLowerCase();
  if (status === "passed") return { status: "pass" };
  if (status === "failed") {
    const rawMsg =
      Array.isArray(assertion.failureMessages) && assertion.failureMessages.length > 0
        ? assertion.failureMessages.join("\n")
        : suiteFailureMsg;
    const message = compactMessage(rawMsg) || "Canary assertion failed";
    return { status: "fail", message };
  }
  if (status === "skipped" || status === "pending" || status === "todo" || status === "disabled") {
    return { status: "untested", message: `Canary test ${status}` };
  }
  return { status: "untested", message: `Unknown canary status: ${assertion.status ?? "empty"}` };
}

/**
 * Parse Vitest `--reporter=json` output from `test:e2e:real-cli` into per-agent canary verdicts
 * and the daemon `pluginLogs` verdict.
 *
 * Vitest `skipped`/`pending` maps to `"untested"`, never `"pass"`.
 * Suite-level failures (e.g. daemon startup / `beforeAll` failure with empty assertions) map to `"fail"`.
 */
export function parseCanaryVitestJson(
  jsonPayload: unknown,
  agents: readonly RealCliAgentId[] = REAL_CLI_AGENTS,
): ParsedCanaryResults {
  const agentResults = {} as Record<RealCliAgentId, RealCliCanaryResult>;
  for (const agent of REAL_CLI_AGENTS) {
    agentResults[agent] = { status: "untested", message: "Canary test results not available" };
  }
  let pluginLogs: { status: "pass" | "fail" | "untested"; message?: string } = {
    status: "untested",
    message: "Canary plugin logs check not available",
  };

  if (!jsonPayload || typeof jsonPayload !== "object") {
    return { agents: agentResults, pluginLogs };
  }

  const report = jsonPayload as VitestJsonReport;
  const suites = Array.isArray(report.testResults) ? report.testResults : [];
  const assertions: VitestAssertionResult[] = [];
  const suiteFailureMessages: string[] = [];
  let anySuiteFailed = report.success === false;

  for (const suite of suites) {
    if (suite.status === "failed") anySuiteFailed = true;
    if (typeof suite.message === "string" && suite.message.trim().length > 0) {
      suiteFailureMessages.push(suite.message);
    }
    if (Array.isArray(suite.assertionResults)) {
      assertions.push(...suite.assertionResults);
    }
  }

  const suiteFailureMsg = compactMessage(suiteFailureMessages.join("\n"));

  for (const agent of agents) {
    const pattern = CANARY_AGENT_PATTERNS[agent];
    const matched = assertions.find((a) => pattern.test(a.title ?? "") || pattern.test(a.fullName ?? ""));
    if (matched) {
      agentResults[agent] = mapVitestAssertion(matched, suiteFailureMsg);
    } else if (anySuiteFailed) {
      agentResults[agent] = {
        status: "fail",
        message: suiteFailureMsg || "Canary test suite failed before agent test ran",
      };
    } else {
      agentResults[agent] = {
        status: "untested",
        message: "Canary test not found in Vitest JSON report",
      };
    }
  }

  const logsAssertion = assertions.find(
    (a) => PLUGIN_LOGS_PATTERN.test(a.title ?? "") || PLUGIN_LOGS_PATTERN.test(a.fullName ?? ""),
  );
  if (logsAssertion) {
    pluginLogs = mapVitestAssertion(logsAssertion, suiteFailureMsg);
  } else if (anySuiteFailed) {
    pluginLogs = {
      status: "fail",
      message: suiteFailureMsg || "Canary test suite failed before plugin log check ran",
    };
  } else {
    pluginLogs = {
      status: "untested",
      message: "Plugin logs check not found in Vitest JSON report",
    };
  }

  return { agents: agentResults, pluginLogs };
}

function getInstallMetaEntry(
  installMeta: InstallMetaPayload | null | undefined,
  agent: RealCliAgentId,
): InstallMetaAgentEntry | undefined {
  if (!installMeta || typeof installMeta !== "object") return undefined;
  return installMeta.agents?.[agent] ?? installMeta[agent];
}

function readJsonFileSafe<T>(filePath: string): { ok: true; value: T } | { ok: false; error: string } {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return { ok: true, value: JSON.parse(raw) as T };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Evaluate a directory produced by `capture-tui-fixtures.mjs --isolated-only --continue-on-error`
 * combined with optional `installMeta` and Vitest canary JSON output, producing `RealCliNightlyReport`.
 */
export async function evaluateCapturedDirectory(
  opts: EvaluateCapturedDirectoryOptions,
): Promise<RealCliNightlyReport> {
  const agents = opts.agents ? [...opts.agents] : [...REAL_CLI_AGENTS];
  const isolatedOnly = opts.isolatedOnly ?? true;
  const includePrompts = opts.includePrompts ?? false;
  const installMeta = opts.installMeta ?? null;

  const manifestPath = path.join(opts.capturedDir, "manifest.json");
  const manifestRead = fs.existsSync(manifestPath)
    ? readJsonFileSafe<CapturedManifest>(manifestPath)
    : ({ ok: false, error: `manifest.json not found in ${opts.capturedDir}` } as const);
  const manifest: CapturedManifest | null = manifestRead.ok ? manifestRead.value : null;
  const manifestLoadError = manifestRead.ok ? null : manifestRead.error;

  let parsedCanary: ParsedCanaryResults;
  if (opts.canaryResults) {
    parsedCanary = opts.canaryResults;
  } else if (opts.skipCanary) {
    const skippedAgents = {} as Record<RealCliAgentId, RealCliCanaryResult>;
    for (const agent of REAL_CLI_AGENTS) {
      skippedAgents[agent] = { status: "untested", message: "Canary skipped (--skip-canary)" };
    }
    parsedCanary = {
      agents: skippedAgents,
      pluginLogs: { status: "untested", message: "Canary skipped (--skip-canary)" },
    };
  } else {
    parsedCanary = parseCanaryVitestJson(opts.canaryJson, agents);
  }

  const rawStaticSpecs: StaticScenarioEvalSpec[] = buildScenarioSpecs(agents, includePrompts);
  const rawSequenceSpecs: SequenceScenarioEvalSpec[] = buildSequenceSpecs(agents, includePrompts);
  // `onlyWhenNamed` scenarios need an older CLI: the default capture run skips them, so they are not missing here.
  const staticSpecs = rawStaticSpecs.filter((s) => !s.onlyWhenNamed && (!isolatedOnly || s.isolatedConfig));
  const sequenceSpecs = isolatedOnly ? rawSequenceSpecs.filter((s) => s.isolatedConfig) : rawSequenceSpecs;

  const manifestErrors = Array.isArray(manifest?.errors) ? manifest.errors : [];
  const manifestFixtures = Array.isArray(manifest?.fixtures) ? manifest.fixtures : [];
  const manifestSequences = Array.isArray(manifest?.sequences) ? manifest.sequences : [];

  const agentReports: RealCliAgentReport[] = [];

  for (const agent of agents) {
    const metaEntry = getInstallMetaEntry(installMeta, agent);
    const metaInstallStatus = metaEntry?.installStatus ?? metaEntry?.status;
    const installError = metaEntry?.installError ?? metaEntry?.error;

    const manifestVersion =
      manifest?.cliVersions?.[agent] ??
      manifestFixtures.find((f) => f.agent === agent && typeof f.cliVersion === "string")?.cliVersion ??
      manifestSequences.find((s) => s.agent === agent && typeof s.cliVersion === "string")?.cliVersion ??
      null;

    const version =
      typeof metaEntry?.version === "string" && metaEntry.version.trim().length > 0
        ? metaEntry.version.trim()
        : typeof manifestVersion === "string" && manifestVersion.trim().length > 0
          ? manifestVersion.trim()
          : null;

    let installStatus: "installed" | "missing" | "install_failed";
    if (metaInstallStatus === "installed" || metaInstallStatus === "missing" || metaInstallStatus === "install_failed") {
      installStatus = metaInstallStatus;
    } else if (version !== null) {
      installStatus = "installed";
    } else if (manifestErrors.some((e) => e.agent === agent && e.reason === "cli_missing")) {
      installStatus = "missing";
    } else if (
      manifestFixtures.some((f) => f.agent === agent) ||
      manifestSequences.some((s) => s.agent === agent)
    ) {
      installStatus = "installed";
    } else {
      installStatus = "missing";
    }

    const agentStaticSpecs = staticSpecs.filter((s) => s.agent === agent);
    const agentSequenceSpecs = sequenceSpecs.filter((s) => s.agent === agent);

    const unavailableReason =
      installStatus === "install_failed"
        ? installError
          ? `CLI install failed: ${installError}`
          : `CLI "${agent}" installation failed`
        : installStatus === "missing"
          ? `CLI "${agent}" not installed`
          : null;

    const canary: RealCliCanaryResult =
      unavailableReason !== null
        ? { status: "untested", message: unavailableReason }
        : parsedCanary.agents[agent];

    const scenarios: RealCliScenarioResult[] = [];

    for (const spec of agentStaticSpecs) {
      if (unavailableReason !== null) {
        scenarios.push({
          scenario: spec.scenario,
          kind: "static",
          status: "untested",
          failures: [],
          untestedReason: unavailableReason,
        });
        continue;
      }

      const captureErr = manifestErrors.find(
        (e) => e.agent === agent && e.scenario === spec.scenario && e.kind === "static",
      );
      if (captureErr) {
        scenarios.push({
          scenario: spec.scenario,
          kind: "static",
          status: "untested",
          failures: [],
          untestedReason: `${captureErr.reason}: ${compactMessage(captureErr.message) || "capture failed"}`,
        });
        continue;
      }

      if (manifestLoadError !== null) {
        scenarios.push({
          scenario: spec.scenario,
          kind: "static",
          status: "untested",
          failures: [],
          untestedReason: `Captured manifest unavailable: ${manifestLoadError}`,
        });
        continue;
      }

      const fixtureEntry = manifestFixtures.find((f) => f.agent === agent && f.scenario === spec.scenario);
      const screenRel = fixtureEntry?.screenFile ?? `${agent}/${spec.scenario}.screen.txt`;
      const metaRel = fixtureEntry?.metaFile ?? `${agent}/${spec.scenario}.meta.json`;
      const screenPath = path.join(opts.capturedDir, screenRel);
      const metaPath = path.join(opts.capturedDir, metaRel);

      if (!fs.existsSync(screenPath) || !fs.existsSync(metaPath)) {
        scenarios.push({
          scenario: spec.scenario,
          kind: "static",
          status: "untested",
          failures: [],
          untestedReason: `Captured fixture files missing (${screenRel})`,
        });
        continue;
      }

      const metaRead = readJsonFileSafe<StaticFixtureMeta>(metaPath);
      if (!metaRead.ok) {
        scenarios.push({
          scenario: spec.scenario,
          kind: "static",
          status: "untested",
          failures: [],
          untestedReason: `Captured fixture meta unreadable: ${metaRead.error}`,
        });
        continue;
      }

      let screenText: string;
      try {
        screenText = fs.readFileSync(screenPath, "utf8");
      } catch (error) {
        scenarios.push({
          scenario: spec.scenario,
          kind: "static",
          status: "untested",
          failures: [],
          untestedReason: `Captured screen unreadable: ${error instanceof Error ? error.message : String(error)}`,
        });
        continue;
      }

      let baselineScreenText: string | undefined;
      if (opts.baselineDir) {
        const baselineScreenPath = path.join(opts.baselineDir, agent, `${spec.scenario}.screen.txt`);
        if (fs.existsSync(baselineScreenPath)) {
          try {
            baselineScreenText = fs.readFileSync(baselineScreenPath, "utf8");
          } catch {
            baselineScreenText = undefined;
          }
        }
      }

      scenarios.push(
        evaluateStaticFixture({
          spec,
          screenText,
          meta: metaRead.value,
          baselineScreenText,
        }),
      );
    }

    for (const spec of agentSequenceSpecs) {
      if (unavailableReason !== null) {
        scenarios.push({
          scenario: spec.scenario,
          kind: "sequence",
          status: "untested",
          failures: [],
          untestedReason: unavailableReason,
        });
        continue;
      }

      const captureErr = manifestErrors.find(
        (e) => e.agent === agent && e.scenario === spec.scenario && e.kind === "sequence",
      );
      if (captureErr) {
        scenarios.push({
          scenario: spec.scenario,
          kind: "sequence",
          status: "untested",
          failures: [],
          untestedReason: `${captureErr.reason}: ${compactMessage(captureErr.message) || "capture failed"}`,
        });
        continue;
      }

      if (manifestLoadError !== null) {
        scenarios.push({
          scenario: spec.scenario,
          kind: "sequence",
          status: "untested",
          failures: [],
          untestedReason: `Captured manifest unavailable: ${manifestLoadError}`,
        });
        continue;
      }

      const seqMetaPath = path.join(opts.capturedDir, agent, `${spec.scenario}.meta.json`);
      if (!fs.existsSync(seqMetaPath)) {
        scenarios.push({
          scenario: spec.scenario,
          kind: "sequence",
          status: "untested",
          failures: [],
          untestedReason: `Captured sequence meta missing (${agent}/${spec.scenario}.meta.json)`,
        });
        continue;
      }

      try {
        scenarios.push(
          await evaluateSequenceFixture({
            spec,
            capturedDir: opts.capturedDir,
            baselineDir: opts.baselineDir,
          }),
        );
      } catch (error) {
        const errCode = (error as NodeJS.ErrnoException | undefined)?.code;
        if (errCode === "ENOENT") {
          scenarios.push({
            scenario: spec.scenario,
            kind: "sequence",
            status: "untested",
            failures: [],
            untestedReason: `Captured sequence frame missing: ${error instanceof Error ? error.message : String(error)}`,
          });
        } else {
          scenarios.push({
            scenario: spec.scenario,
            kind: "sequence",
            status: "untested",
            failures: [],
            untestedReason: `Captured sequence unreadable: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      }
    }

    const passed = scenarios.filter((s) => s.status === "pass").length;
    const failed = scenarios.filter((s) => s.status === "fail").length;
    const untested = scenarios.filter((s) => s.status === "untested").length;
    const textDriftCount = scenarios.filter((s) => s.textDrift?.changed === true).length;

    let status: "pass" | "fail" | "untested";
    if (installStatus !== "installed") {
      status = "untested";
    } else if (failed > 0 || canary.status === "fail") {
      status = "fail";
    } else if (untested > 0 || canary.status === "untested" || scenarios.length === 0) {
      status = "untested";
    } else {
      status = "pass";
    }

    agentReports.push({
      agent,
      version,
      installStatus,
      ...(installError ? { installError } : {}),
      status,
      canary,
      scenarios,
      summary: { passed, failed, untested, textDriftCount },
    });
  }

  const pluginLogs = parsedCanary.pluginLogs;
  const ok =
    agentReports.length > 0 &&
    agentReports.every((a) => a.status === "pass") &&
    pluginLogs.status !== "fail" &&
    pluginLogs.status !== "untested";

  return {
    schemaVersion: 1,
    generatedAt: opts.generatedAt ?? new Date().toISOString(),
    platform: opts.platform ?? `${process.platform}-${process.arch}`,
    nodeVersion: opts.nodeVersion ?? process.version,
    tmuxVersion: opts.tmuxVersion ?? installMeta?.tmuxVersion ?? manifest?.tmuxVersion ?? "unknown",
    paseoVersion: opts.paseoVersion ?? installMeta?.paseoVersion ?? "unknown",
    artifactName: opts.artifactName ?? installMeta?.artifactName ?? "real-cli-captured-screens",
    isolatedOnly,
    pluginLogs,
    agents: agentReports,
    ok,
  };
}
