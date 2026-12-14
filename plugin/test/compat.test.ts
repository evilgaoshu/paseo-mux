import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  UPSTREAM_BASELINES,
  checkCompat,
  checkVersionCompat,
  compareVersions,
  parseVersion,
} from "../server/compat.js";
import { buildAgentCliBaselines, defaultAgentCliBaselines, harnesses } from "../server/harness/registry.js";
import { compatWarningSchema } from "../shared/rpc.js";

const READ_COMPAT_SCRIPT = fileURLToPath(new URL("../../scripts/read-compat.mjs", import.meta.url));

function mustParse(raw: string) {
  const parsed = parseVersion(raw);
  if (!parsed) throw new Error(`Expected "${raw}" to parse`);
  return parsed;
}

describe("parseVersion", () => {
  it("parses real backend, Paseo, and agent CLI version outputs", () => {
    expect(parseVersion("0.1.23")).toEqual({ major: 0, minor: 1, patch: 23, letter: null, prerelease: [] });
    expect(parseVersion("hc 0.1.23")).toEqual({ major: 0, minor: 1, patch: 23, letter: null, prerelease: [] });
    expect(parseVersion("rex 1.0.1")).toEqual({ major: 1, minor: 0, patch: 1, letter: null, prerelease: [] });
    expect(parseVersion("rex 1.0.1 autostart=0")).toEqual({ major: 1, minor: 0, patch: 1, letter: null, prerelease: [] });
    expect(parseVersion("tmux 3.5a")).toEqual({ major: 3, minor: 5, patch: 0, letter: "a", prerelease: [] });
    expect(parseVersion("tmux 3.4")).toEqual({ major: 3, minor: 4, patch: 0, letter: null, prerelease: [] });
    expect(parseVersion("tmux next-3.5")).toEqual({ major: 3, minor: 5, patch: 0, letter: null, prerelease: [] });
    expect(parseVersion("2.1.332 (Claude Code)")).toEqual({ major: 2, minor: 1, patch: 332, letter: null, prerelease: [] });
    expect(parseVersion("codex-cli 0.174.0")).toEqual({ major: 0, minor: 174, patch: 0, letter: null, prerelease: [] });
    expect(parseVersion("1.8.0")).toEqual({ major: 1, minor: 8, patch: 0, letter: null, prerelease: [] });
    expect(parseVersion("v0.21.0-beta.1+build.42")).toEqual({
      major: 0,
      minor: 21,
      patch: 0,
      letter: null,
      prerelease: ["beta", 1],
    });
    expect(parseVersion("@getpaseo/cli/0.20.3 darwin-arm64")).toEqual({
      major: 0,
      minor: 20,
      patch: 3,
      letter: null,
      prerelease: [],
    });
  });

  it("returns null for missing, blank, or unparsable version strings", () => {
    expect(parseVersion(null)).toBeNull();
    expect(parseVersion(undefined)).toBeNull();
    expect(parseVersion("")).toBeNull();
    expect(parseVersion("   \t  ")).toBeNull();
    expect(parseVersion("unknown")).toBeNull();
    expect(parseVersion("dev")).toBeNull();
    expect(parseVersion("tmux master")).toBeNull();
    expect(parseVersion("x".repeat(120))).toBeNull();
    expect(parseVersion("1.2.3.4")).toBeNull();
    expect(parseVersion("3.5ab")).toBeNull();
    expect(parseVersion("foo1.2.3")).toBeNull();
  });
});

describe("compareVersions", () => {
  it("orders major, minor, and patch numerically", () => {
    expect(compareVersions(mustParse("1.0.0"), mustParse("1.0.0"))).toBe(0);
    expect(compareVersions(mustParse("0.9.9"), mustParse("1.0.0"))).toBe(-1);
    expect(compareVersions(mustParse("1.2.0"), mustParse("1.10.0"))).toBe(-1);
    expect(compareVersions(mustParse("1.2.3"), mustParse("1.2.10"))).toBe(-1);
    expect(compareVersions(mustParse("2.0.0"), mustParse("1.99.99"))).toBe(1);
  });

  it("orders tmux letter suffixes cleanly (no letter < a < b)", () => {
    const ordered = ["tmux 3.4", "tmux 3.5", "tmux 3.5a", "tmux 3.5b", "tmux 3.8a"].map(mustParse);
    for (let i = 0; i < ordered.length; i++) {
      expect(compareVersions(ordered[i]!, ordered[i]!)).toBe(0);
      for (let j = i + 1; j < ordered.length; j++) {
        expect(compareVersions(ordered[i]!, ordered[j]!)).toBe(-1);
        expect(compareVersions(ordered[j]!, ordered[i]!)).toBe(1);
      }
    }
  });

  it("follows SemVer 2.0.0 prerelease precedence", () => {
    expect(compareVersions(mustParse("1.0.1-rc.1"), mustParse("1.0.1"))).toBe(-1);
    expect(compareVersions(mustParse("1.0.1"), mustParse("1.0.1-rc.1"))).toBe(1);
    expect(compareVersions(mustParse("1.0.1-alpha.1"), mustParse("1.0.1-beta.1"))).toBe(-1);
    expect(compareVersions(mustParse("1.0.1-rc.2"), mustParse("1.0.1-rc.10"))).toBe(-1);
    expect(compareVersions(mustParse("1.0.2-rc.1"), mustParse("1.0.1"))).toBe(1);
    expect(compareVersions(mustParse("1.0.0-alpha"), mustParse("1.0.0-alpha.1"))).toBe(-1);
    expect(compareVersions(mustParse("1.0.0-1"), mustParse("1.0.0-alpha"))).toBe(-1);
    expect(compareVersions(mustParse("1.0.0+build.1"), mustParse("1.0.0+build.2"))).toBe(0);
  });
});

describe("checkVersionCompat", () => {
  it("returns null for exact match, newer minor/patch, newer prerelease in same major, or missing detected version", () => {
    expect(checkVersionCompat("herdrCore", "0.1.23", "hc 0.1.23")).toBeNull();
    expect(checkVersionCompat("herdrCore", "0.1.23", "hc 0.1.24")).toBeNull();
    expect(checkVersionCompat("herdrCore", "0.1.23", "hc 0.2.0")).toBeNull();
    expect(checkVersionCompat("rex", "1.0.1", "rex 1.0.2-rc.1")).toBeNull();
    expect(checkVersionCompat("tmux", "3.4", "tmux 3.5a")).toBeNull();
    expect(checkVersionCompat("tmux", "3.4", "tmux 3.8a")).toBeNull();
    expect(checkVersionCompat("paseo", "0.20.3", null)).toBeNull();
    expect(checkVersionCompat("paseo", "0.20.3", undefined)).toBeNull();
    expect(checkVersionCompat("paseo", "0.20.3", "   ")).toBeNull();
  });

  it("reports 'older' when major matches and detected is older than baseline (including prerelease of baseline)", () => {
    const olderPatch = checkVersionCompat("herdrCore", "0.1.23", "hc 0.1.22");
    expect(olderPatch).not.toBeNull();
    expect(compatWarningSchema.parse(olderPatch)).toMatchObject({
      dependency: "herdrCore",
      baseline: "0.1.23",
      detected: "hc 0.1.22",
      reason: "older",
    });

    const olderMinor = checkVersionCompat("tmux", "3.4", "tmux 3.3a");
    expect(olderMinor).not.toBeNull();
    expect(compatWarningSchema.parse(olderMinor)).toMatchObject({
      dependency: "tmux",
      baseline: "3.4",
      detected: "tmux 3.3a",
      reason: "older",
    });

    const prereleaseOfBaseline = checkVersionCompat("rex", "1.0.1", "rex 1.0.1-rc.1");
    expect(prereleaseOfBaseline).not.toBeNull();
    expect(compatWarningSchema.parse(prereleaseOfBaseline)).toMatchObject({
      dependency: "rex",
      baseline: "1.0.1",
      detected: "rex 1.0.1-rc.1",
      reason: "older",
    });
  });

  it("reports 'major-mismatch' for both older and newer major versions (including prereleases)", () => {
    const lowerMajor = checkVersionCompat("rex", "1.0.1", "rex 0.4.2");
    expect(lowerMajor).not.toBeNull();
    expect(compatWarningSchema.parse(lowerMajor)).toMatchObject({
      dependency: "rex",
      baseline: "1.0.1",
      detected: "rex 0.4.2",
      reason: "major-mismatch",
    });
    expect(lowerMajor!.message).toContain("older major");

    const higherMajor = checkVersionCompat("rex", "1.0.1", "rex 2.0.0");
    expect(higherMajor).not.toBeNull();
    expect(compatWarningSchema.parse(higherMajor)).toMatchObject({
      dependency: "rex",
      baseline: "1.0.1",
      detected: "rex 2.0.0",
      reason: "major-mismatch",
    });
    expect(higherMajor!.message).toContain("newer major");

    const higherMajorPre = checkVersionCompat("rex", "1.0.1", "rex 2.0.0-alpha.1");
    expect(higherMajorPre).not.toBeNull();
    expect(compatWarningSchema.parse(higherMajorPre)).toMatchObject({
      dependency: "rex",
      baseline: "1.0.1",
      detected: "rex 2.0.0-alpha.1",
      reason: "major-mismatch",
    });
  });

  it("reports 'unparsable' for non-empty unparsable versions and enforces schema caps", () => {
    for (const bad of ["dev", "unknown", "tmux master", "x".repeat(150)]) {
      const warning = checkVersionCompat("tmux", "3.4", bad);
      expect(warning).not.toBeNull();
      const parsed = compatWarningSchema.parse(warning);
      expect(parsed.reason).toBe("unparsable");
      expect(parsed.detected.length).toBeLessThanOrEqual(120);
      expect(parsed.message.length).toBeLessThanOrEqual(240);
    }
  });
});

describe("checkCompat & harness registry baselines", () => {
  it("derives agent CLI baselines from registered adapters (skipping adapters without verifiedBaseline)", () => {
    expect(buildAgentCliBaselines(harnesses)).toEqual(defaultAgentCliBaselines);
    expect(defaultAgentCliBaselines).toEqual({
      pi: "1.8.0",
      claude: "2.1.332",
      codex: "0.172.0",
      agy: "1.5.25",
    });
  });

  it("returns no warnings when all detected versions meet or exceed baselines (same major)", () => {
    const warnings = checkCompat({
      cliVersions: {
        paseo: "0.21.1",
        backends: {
          herdrCore: "hc 0.1.23",
          rex: "rex 1.0.1 autostart=0",
          tmux: "tmux 3.5a",
        },
        agents: {
          claude: "2.1.332 (Claude Code)",
          codex: "codex-cli 0.174.0",
          pi: "1.8.0",
          agy: "1.5.27",
        },
      },
      agentBaselines: defaultAgentCliBaselines,
    });
    expect(warnings).toEqual([]);
  });

  it("checks paseo, backends (preferring cliVersions over live backend fallback), and sorted agents", () => {
    const warnings = checkCompat({
      cliVersions: {
        paseo: "0.19.0",
        backends: {
          herdrCore: null,
          rex: "rex 2.0.0",
          tmux: "tmux 3.5a",
        },
        agents: {
          pi: "1.7.0",
          agy: "dev",
          claude: null,
          codex: "codex-cli 0.174.0",
          unknownAgent: "0.0.1",
        },
      },
      backends: {
        herdrCore: "0.1.20",
        rex: "1.0.1",
        tmux: "3.2",
      },
      agentBaselines: defaultAgentCliBaselines,
    });

    expect(warnings.map((w) => [w.dependency, w.reason, w.detected])).toEqual([
      ["paseo", "older", "0.19.0"],
      ["herdrCore", "older", "0.1.20"],
      ["rex", "major-mismatch", "rex 2.0.0"],
      ["agy", "unparsable", "dev"],
      ["pi", "older", "1.7.0"],
    ]);
    for (const warning of warnings) {
      expect(() => compatWarningSchema.parse(warning)).not.toThrow();
    }
  });
});

describe("scripts/read-compat.mjs", () => {
  it("prints exact UPSTREAM_BASELINES values for every CI key without npm dependencies", () => {
    const expected: Record<string, string> = {
      "herdrCore.version": UPSTREAM_BASELINES.herdrCore.version,
      "herdrCore.linuxX64Sha256": UPSTREAM_BASELINES.herdrCore.linuxX64Sha256,
      "rex.version": UPSTREAM_BASELINES.rex.version,
      "rex.commit": UPSTREAM_BASELINES.rex.commit,
      "rex.linuxAmd64Sha256": UPSTREAM_BASELINES.rex.linuxAmd64Sha256,
      "tmux.version": UPSTREAM_BASELINES.tmux.version,
      "paseo.version": UPSTREAM_BASELINES.paseo.version,
    };

    for (const [key, value] of Object.entries(expected)) {
      const stdout = execFileSync(process.execPath, [READ_COMPAT_SCRIPT, key], { encoding: "utf8" });
      expect(stdout.trim(), `read-compat.mjs ${key}`).toBe(value);
    }
  });

  it("exits non-zero on missing, unknown, non-scalar, or prototype keys", () => {
    for (const args of [[], ["nope.version"], ["herdrCore"], ["__proto__.toString"], ["constructor"]]) {
      const res = spawnSync(process.execPath, [READ_COMPAT_SCRIPT, ...args], { encoding: "utf8" });
      expect(res.status, `args=${JSON.stringify(args)}`).not.toBe(0);
    }
  });
});
