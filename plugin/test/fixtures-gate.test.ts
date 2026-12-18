import { lstatSync, readdirSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { harnesses } from "../server/harness/registry.js";

/** Maximum allowed size in bytes for any checked-in fixture file under `test/fixtures/`. */
const MAX_FIXTURE_FILE_BYTES = 32 * 1024;
/** Aggregate TUI fixture index (`tui/manifest.json`) tracks all static screens and interactive sequences. */
const MAX_TUI_MANIFEST_BYTES = 64 * 1024;
/** Multi-agent empirical slash-command catalog (`slash-effects/observed.json`) aggregates ~288 command rows across 4 CLIs. */
const MAX_OBSERVED_CATALOG_BYTES = 256 * 1024;
/** Maximum allowed non-empty JSONL lines per fixture file (prevents raw multi-turn transcript dumps). */
const MAX_JSONL_FIXTURE_LINES = 64;
/** Maximum allowed lines per `.screen.txt` fixture file (prevents accidental scrollback dumps). */
const MAX_SCREEN_FIXTURE_LINES = 120;

const FIXTURES_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const TUI_FIXTURES_DIR = path.join(FIXTURES_ROOT, "tui");
const REX_FIXTURES_DIR = path.join(FIXTURES_ROOT, "rex");

interface TuiManifestFixture {
  agent: string;
  scenario: string;
  screenFile: string;
  metaFile: string;
  expectedStatus: string;
  expectedDialog: boolean;
  cliVersion: string;
}

interface TuiManifestSequence {
  agent: string;
  scenario: string;
  metaFile: string;
  stepCount: number;
  cliVersion: string;
}

interface TuiManifest {
  schemaVersion: number;
  fixtures: TuiManifestFixture[];
  sequences?: TuiManifestSequence[];
}

interface TuiSequenceMeta {
  steps: Array<{ screenFile: string }>;
}

interface RexMeta {
  fixtures: Array<{ id: string; file: string }>;
}

interface RequiredHarnessScenarios {
  /** Required static scenarios in `tui/manifest.json` `fixtures[]`. */
  readonly requiredFixtures: readonly string[];
  /** Required interactive frame sequences in `tui/manifest.json` `sequences[]`. */
  readonly requiredSequences: readonly string[];
}

/**
 * Minimum required real-captured TUI fixture matrix per dedicated harness in `registry.ts`.
 * Every dedicated harness must cover at least idle + workspace-trust + interactive trust sequence;
 * prompt-guarded TUI harnesses additionally cover placeholder/idle, draft, slash popup, mention popup,
 * and bash mode; harnesses with checked-in tool-approval captures pin those scenarios too.
 */
const REQUIRED_TUI_SCENARIOS: Readonly<Record<string, RequiredHarnessScenarios>> = {
  claude: {
    requiredFixtures: [
      "idle",
      "trust-prompt",
      "approval-bash",
      "approval-bash-hook-wait",
      "approval-write",
      "input-placeholder",
      "input-draft",
      "input-slash-popup",
      "input-mention-popup",
      "input-bash-empty",
      "input-bash-draft",
    ],
    requiredSequences: [
      "trust-prompt-allow",
      "trust-prompt-deny",
      "approval-bash-nav-deny",
      "approval-write-nav-deny",
    ],
  },
  codex: {
    requiredFixtures: [
      "idle",
      "trust-prompt",
      "approval-command",
      "input-placeholder",
      "input-draft",
      "input-slash-popup",
      "input-mention-popup",
      "input-bash-empty",
      "input-bash-draft",
    ],
    requiredSequences: ["trust-prompt-allow", "trust-prompt-deny", "approval-command-nav-deny"],
  },
  agy: {
    requiredFixtures: [
      "trust-prompt",
      "approval-command",
      "idle-ansi",
      "draft-ansi",
      "slash-popup-ansi",
      "mention-popup-ansi",
      "bash-mode-ansi",
    ],
    requiredSequences: ["trust-prompt-nav-deny", "approval-command-nav-deny"],
  },
  pi: {
    requiredFixtures: ["idle", "trust-prompt"],
    requiredSequences: ["trust-prompt-allow", "trust-prompt-deny"],
  },
};

interface WalkedFile {
  absPath: string;
  relPosix: string;
  size: number;
}

function walkFixtureFiles(rootDir: string): WalkedFile[] {
  const results: WalkedFile[] = [];
  const visit = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const absPath = path.join(dir, entry.name);
      const relPosix = path.relative(rootDir, absPath).replace(/\\/g, "/");
      const st = lstatSync(absPath);
      expect(st.isSymbolicLink(), `Fixture tree must not contain symlinks: ${relPosix}`).toBe(false);
      if (st.isDirectory()) {
        visit(absPath);
      } else if (st.isFile()) {
        results.push({ absPath, relPosix, size: st.size });
      }
    }
  };
  visit(rootDir);
  return results.sort((a, b) => a.relPosix.localeCompare(b.relPosix));
}

describe("fixture gate (Issue #151 Phase 5)", () => {
  const allFixtures = walkFixtureFiles(FIXTURES_ROOT);

  it("enforces non-empty files and the 32 KiB per-file byte cap across all files in test/fixtures/", () => {
    expect(allFixtures.length).toBeGreaterThan(0);
    const oversized: string[] = [];
    const empty: string[] = [];

    for (const file of allFixtures) {
      if (file.size <= 0) empty.push(file.relPosix);
      const limit =
        file.relPosix === "slash-effects/observed.json"
          ? MAX_OBSERVED_CATALOG_BYTES
          : file.relPosix === "tui/manifest.json"
            ? MAX_TUI_MANIFEST_BYTES
            : MAX_FIXTURE_FILE_BYTES;
      if (file.size > limit) {
        oversized.push(`${file.relPosix} (${file.size} bytes > ${limit})`);
      }
    }

    expect(empty, `Empty fixture files found: ${empty.join(", ")}`).toEqual([]);
    expect(oversized, `Fixture files exceeding 32 KiB cap: ${oversized.join(", ")}`).toEqual([]);
  });

  it("enforces anti-log-dump line bounds and JSON / JSONL syntax validity across test/fixtures/", () => {
    const jsonErrors: string[] = [];
    const jsonlErrors: string[] = [];
    const screenErrors: string[] = [];

    for (const file of allFixtures) {
      if (file.relPosix.endsWith(".json")) {
        try {
          JSON.parse(readFileSync(file.absPath, "utf8"));
        } catch (error) {
          jsonErrors.push(`${file.relPosix}: ${String(error)}`);
        }
      } else if (file.relPosix.endsWith(".jsonl")) {
        const lines = readFileSync(file.absPath, "utf8")
          .split(/\r?\n/)
          .filter((line) => line.trim().length > 0);
        if (lines.length < 1 || lines.length > MAX_JSONL_FIXTURE_LINES) {
          jsonlErrors.push(
            `${file.relPosix}: expected 1..${MAX_JSONL_FIXTURE_LINES} non-empty JSONL lines, got ${lines.length}`,
          );
        }
        for (const [index, line] of lines.entries()) {
          try {
            JSON.parse(line);
          } catch (error) {
            jsonlErrors.push(`${file.relPosix}:${index + 1}: ${String(error)}`);
          }
        }
      } else if (file.relPosix.endsWith(".screen.txt")) {
        const lines = readFileSync(file.absPath, "utf8").split(/\r?\n/);
        if (lines.length < 1 || lines.length > MAX_SCREEN_FIXTURE_LINES) {
          screenErrors.push(
            `${file.relPosix}: expected 1..${MAX_SCREEN_FIXTURE_LINES} lines, got ${lines.length}`,
          );
        }
      }
    }

    expect(jsonErrors, `Invalid JSON fixtures:\n${jsonErrors.join("\n")}`).toEqual([]);
    expect(jsonlErrors, `Invalid or oversized JSONL fixtures:\n${jsonlErrors.join("\n")}`).toEqual([]);
    expect(screenErrors, `Oversized TUI screen fixtures:\n${screenErrors.join("\n")}`).toEqual([]);
  });

  it("verifies tui/manifest.json referential integrity, sequence step counts, uniqueness, and zero orphans", () => {
    const manifestPath = path.join(TUI_FIXTURES_DIR, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as TuiManifest;
    const referenced = new Set<string>(["manifest.json", "README.md"]);

    const seenFixtures = new Set<string>();
    for (const entry of manifest.fixtures) {
      const key = `${entry.agent}:${entry.scenario}`;
      expect(seenFixtures.has(key), `Duplicate fixture entry in tui/manifest.json: ${key}`).toBe(false);
      seenFixtures.add(key);

      for (const rel of [entry.screenFile, entry.metaFile]) {
        const normalized = rel.replace(/\\/g, "/");
        referenced.add(normalized);
        const abs = path.join(TUI_FIXTURES_DIR, normalized);
        expect(existsSync(abs), `Missing TUI fixture referenced by manifest.json: ${normalized}`).toBe(true);
        expect(lstatSync(abs).size, `Empty TUI fixture referenced by manifest.json: ${normalized}`).toBeGreaterThan(0);
      }
    }

    const seenSequences = new Set<string>();
    for (const seq of manifest.sequences ?? []) {
      const key = `${seq.agent}:${seq.scenario}`;
      expect(seenSequences.has(key), `Duplicate sequence entry in tui/manifest.json: ${key}`).toBe(false);
      seenSequences.add(key);

      const metaRel = seq.metaFile.replace(/\\/g, "/");
      referenced.add(metaRel);
      const metaAbs = path.join(TUI_FIXTURES_DIR, metaRel);
      expect(existsSync(metaAbs), `Missing sequence metaFile: ${metaRel}`).toBe(true);

      const meta = JSON.parse(readFileSync(metaAbs, "utf8")) as TuiSequenceMeta;
      expect(Array.isArray(meta.steps), `Sequence meta missing steps array: ${metaRel}`).toBe(true);
      expect(seq.stepCount, `Sequence stepCount must be > 0: ${key}`).toBeGreaterThan(0);
      expect(meta.steps.length, `Sequence stepCount mismatch for ${key}`).toBe(seq.stepCount);

      for (const step of meta.steps) {
        const rawStep = step.screenFile.replace(/\\/g, "/");
        const stepRel = rawStep.includes("/") ? rawStep : `${seq.agent}/${rawStep}`;
        referenced.add(stepRel);
        const stepAbs = path.join(TUI_FIXTURES_DIR, stepRel);
        expect(existsSync(stepAbs), `Missing sequence step screenFile: ${stepRel}`).toBe(true);
        expect(lstatSync(stepAbs).size, `Empty sequence step screenFile: ${stepRel}`).toBeGreaterThan(0);
      }
    }

    const tuiFiles = walkFixtureFiles(TUI_FIXTURES_DIR).map((f) => f.relPosix);
    const orphans = tuiFiles.filter((rel) => !referenced.has(rel));
    expect(orphans, `Orphaned unreferenced files under test/fixtures/tui/: ${orphans.join(", ")}`).toEqual([]);
  });

  it("verifies rex/meta.json referential integrity and zero orphaned case files", () => {
    const metaPath = path.join(REX_FIXTURES_DIR, "meta.json");
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as RexMeta;
    expect(Array.isArray(meta.fixtures) && meta.fixtures.length > 0).toBe(true);

    const referencedCases = new Set<string>();
    for (const entry of meta.fixtures) {
      const rel = entry.file.replace(/\\/g, "/");
      expect(referencedCases.has(rel), `Duplicate rex fixture file in rex/meta.json: ${rel}`).toBe(false);
      referencedCases.add(rel);
      const abs = path.join(REX_FIXTURES_DIR, rel);
      expect(existsSync(abs), `Missing rex fixture file: ${rel}`).toBe(true);
      expect(lstatSync(abs).size, `Empty rex fixture file: ${rel}`).toBeGreaterThan(0);
    }

    const caseFiles = walkFixtureFiles(path.join(REX_FIXTURES_DIR, "cases")).map(
      (f) => `cases/${f.relPosix}`,
    );
    const orphans = caseFiles.filter((rel) => !referencedCases.has(rel));
    expect(orphans, `Orphaned files under test/fixtures/rex/cases/: ${orphans.join(", ")}`).toEqual([]);
  });

  it("enforces the minimum required TUI scenario matrix for every dedicated harness in registry.ts", () => {
    const dedicatedHarnessIds = harnesses
      .filter((adapter) => adapter.nativeKinds !== "any")
      .map((adapter) => adapter.id)
      .sort();

    // Every registered dedicated harness must be explicitly accounted for in the fixture gate matrix.
    expect(Object.keys(REQUIRED_TUI_SCENARIOS).sort()).toEqual(dedicatedHarnessIds);

    const manifest = JSON.parse(
      readFileSync(path.join(TUI_FIXTURES_DIR, "manifest.json"), "utf8"),
    ) as TuiManifest;

    for (const harnessId of dedicatedHarnessIds) {
      const req = REQUIRED_TUI_SCENARIOS[harnessId]!;
      const agentFixtures = manifest.fixtures.filter((f) => f.agent === harnessId);
      const agentSequences = (manifest.sequences ?? []).filter((s) => s.agent === harnessId);
      const fixtureByScenario = new Map(agentFixtures.map((f) => [f.scenario, f]));
      const sequenceScenarios = new Set(agentSequences.map((s) => s.scenario));

      // Every dedicated TUI harness must have at least one idle screen and a trust-prompt dialog fixture.
      expect(
        agentFixtures.some((f) => f.expectedStatus === "idle"),
        `${harnessId} must have at least one expectedStatus="idle" TUI fixture`,
      ).toBe(true);

      const trustFixture = fixtureByScenario.get("trust-prompt");
      expect(trustFixture, `${harnessId} must have a "trust-prompt" TUI fixture`).toBeDefined();
      expect(trustFixture?.expectedStatus, `${harnessId} trust-prompt expectedStatus`).toBe("blocked");
      expect(trustFixture?.expectedDialog, `${harnessId} trust-prompt expectedDialog`).toBe(true);

      for (const scenario of req.requiredFixtures) {
        expect(
          fixtureByScenario.has(scenario),
          `${harnessId} missing required TUI fixture scenario "${scenario}" in tui/manifest.json`,
        ).toBe(true);
      }

      for (const seqScenario of req.requiredSequences) {
        expect(
          sequenceScenarios.has(seqScenario),
          `${harnessId} missing required TUI sequence "${seqScenario}" in tui/manifest.json`,
        ).toBe(true);
      }
    }
  });
});
