/**
 * Thin Vitest runner invoked by `scripts/nightly-real-cli-check.mjs` to evaluate captured real-CLI
 * TUI screens against the plugin's real parsers and write `real-cli-report.json`.
 *
 * Always exits 0 after writing the report JSON so the orchestrator script reads the structured
 * report cleanly and decides the final exit code.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  evaluateCapturedDirectory,
  REAL_CLI_AGENTS,
  type InstallMetaPayload,
  type RealCliAgentId,
} from "./support/real-cli-tui-eval.js";
import { TUI_FIXTURES_DIR } from "./support/tui-replay.js";

function readOptionalJson<T>(filePath: string | undefined): T | undefined {
  if (!filePath || !fs.existsSync(filePath)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

const capturedDir = process.env.PASEO_MUX_EVAL_CAPTURED_DIR?.trim() ?? "";
const baselineDir = process.env.PASEO_MUX_EVAL_BASELINE_DIR?.trim() || TUI_FIXTURES_DIR;
const canaryJsonPath = process.env.PASEO_MUX_EVAL_CANARY_JSON?.trim() || undefined;
const metaJsonPath = process.env.PASEO_MUX_EVAL_META_JSON?.trim() || undefined;
const reportOutPath = process.env.PASEO_MUX_EVAL_REPORT_OUT?.trim() ?? "";

describe("nightly real-CLI TUI parser evaluation", () => {
  it.skipIf(!capturedDir || !reportOutPath)(
    "evaluates captured TUI fixtures and writes RealCliNightlyReport JSON",
    async () => {
      const installMeta = readOptionalJson<InstallMetaPayload>(metaJsonPath) ?? null;
      const canaryJson = readOptionalJson<unknown>(canaryJsonPath);
      const requestedAgents: readonly RealCliAgentId[] =
        Array.isArray(installMeta?.requestedAgents) && installMeta.requestedAgents.length > 0
          ? installMeta.requestedAgents
          : REAL_CLI_AGENTS;

      const report = await evaluateCapturedDirectory({
        capturedDir,
        baselineDir,
        agents: requestedAgents,
        isolatedOnly: installMeta?.isolatedOnly ?? true,
        includePrompts: false,
        installMeta,
        canaryJson,
        skipCanary: installMeta?.skipCanary === true,
        artifactName: installMeta?.artifactName ?? "real-cli-captured-screens",
        paseoVersion: installMeta?.paseoVersion,
        tmuxVersion: installMeta?.tmuxVersion,
      });

      await fsp.mkdir(path.dirname(path.resolve(reportOutPath)), { recursive: true });
      await fsp.writeFile(reportOutPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
      expect(fs.existsSync(reportOutPath)).toBe(true);
    },
  );
});
