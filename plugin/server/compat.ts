import type { CliVersions, CompatWarning } from "../shared/rpc.js";

/**
 * Single source of truth for verified upstream dependency baselines (used by runtime diagnostics
 * compatibility checks, E2E gates, and CI download steps via `scripts/read-compat.mjs`).
 *
 * Keep this module erasable-TypeScript only (no enums, parameter properties, or namespaces) and
 * free of runtime imports so Node scripts can read `UPSTREAM_BASELINES` without installing deps.
 * Per-agent CLI baselines live on each adapter's `cliVersion.verifiedBaseline` declaration
 * (`server/harness/*`) so core server modules remain strictly harness-neutral.
 */
export const UPSTREAM_BASELINES = {
  herdrCore: {
    version: "0.1.23",
    linuxX64Sha256: "c2779a183d8dae5183e08a3492b7fcb24e95d5da26386428365a884a9c02066d",
  },
  rex: {
    version: "1.0.1",
    commit: "fd6318a2a8b1aeb29f554dc25d55aaaa8febbdb0",
    linuxAmd64Sha256: "5edbd023e837b88cc376b547ac0c8408091930ba61cb941e5b429da1e22a19ac",
  },
  tmux: {
    version: "3.4",
  },
  paseo: {
    version: "0.21.1",
  },
} as const;

export interface ParsedVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly letter: string | null;
  readonly prerelease: readonly (number | string)[];
}

export interface CompatCheckInput {
  readonly cliVersions?: CliVersions;
  readonly backends?: {
    readonly herdrCore?: string | null;
    readonly rex?: string | null;
    readonly tmux?: string | null;
  };
  readonly agentBaselines?: Readonly<Record<string, string>>;
}

const MAX_DEP_CHARS = 64;
const MAX_BASELINE_CHARS = 40;
const MAX_DETECTED_CHARS = 120;
const MAX_MESSAGE_CHARS = 240;

const DIGITS_ONLY_RE = /^\d+$/;
const VERSION_TOKEN_RE =
  /(?<![A-Za-z0-9.])[vV]?(\d+)\.(\d+)(?:\.(\d+))?([a-z])?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?![A-Za-z0-9]|\.\d)/;

/**
 * Extract a structured version from raw CLI `--version` / `-V` output.
 * Handles 2-part (`3.4`, `3.5a`, `next-3.5`) and 3-part (`0.1.23`, `v0.21.0-beta.1+build.42`)
 * versions, optional single trailing lowercase letter, optional SemVer prerelease, and optional
 * build metadata (ignored during comparisons). Returns `null` when missing or unparsable.
 */
export function parseVersion(raw: string | null | undefined): ParsedVersion | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = VERSION_TOKEN_RE.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = match[3] !== undefined ? Number(match[3]) : 0;
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const letter = match[4] ?? null;
  const prerelease: (number | string)[] = [];
  if (match[5]) {
    for (const part of match[5].split(".")) {
      if (DIGITS_ONLY_RE.test(part)) {
        const numeric = Number(part);
        prerelease.push(Number.isSafeInteger(numeric) ? numeric : part);
      } else {
        prerelease.push(part);
      }
    }
  }
  return { major, minor, patch, letter, prerelease };
}

/**
 * Compare two parsed versions: `-1` when `a < b`, `0` when equal, `1` when `a > b`.
 * Compares major, minor, patch, letter (`null < "a" < "b"`), and SemVer 2.0.0 prerelease
 * precedence (release > prerelease; numeric identifiers < string identifiers).
 */
export function compareVersions(a: ParsedVersion, b: ParsedVersion): -1 | 0 | 1 {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;

  if (a.letter !== b.letter) {
    if (a.letter === null) return -1;
    if (b.letter === null) return 1;
    return a.letter < b.letter ? -1 : 1;
  }

  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const shared = Math.min(aPre.length, bPre.length);
  for (let i = 0; i < shared; i++) {
    const ai = aPre[i]!;
    const bi = bPre[i]!;
    if (ai === bi) continue;
    if (typeof ai === "number" && typeof bi === "number") {
      return ai < bi ? -1 : 1;
    }
    if (typeof ai === "number") return -1;
    if (typeof bi === "number") return 1;
    return ai < bi ? -1 : 1;
  }
  if (aPre.length === bPre.length) return 0;
  return aPre.length < bPre.length ? -1 : 1;
}

/**
 * Compare a detected CLI/backend version string against its verified baseline.
 * Returns `null` when `detected` is missing/blank (uninstalled tools never warn) or compatible.
 */
export function checkVersionCompat(
  dependency: string,
  baseline: string,
  detected: string | null | undefined,
): CompatWarning | null {
  if (typeof detected !== "string") return null;
  const trimmedDetected = detected.trim();
  if (!trimmedDetected) return null;

  const dep = dependency.trim().slice(0, MAX_DEP_CHARS);
  const base = baseline.trim().slice(0, MAX_BASELINE_CHARS);
  if (!dep || !base) return null;

  const parsedBaseline = parseVersion(base);
  if (!parsedBaseline) return null;

  const detectedOut = trimmedDetected.slice(0, MAX_DETECTED_CHARS);
  const parsedDetected = parseVersion(detectedOut);
  if (!parsedDetected) {
    return {
      dependency: dep,
      baseline: base,
      detected: detectedOut,
      reason: "unparsable",
      message: `${dep}: could not parse detected version "${detectedOut}" (verified baseline ${base})`.slice(0, MAX_MESSAGE_CHARS),
    };
  }

  if (parsedDetected.major !== parsedBaseline.major) {
    const relation = parsedDetected.major < parsedBaseline.major ? "older major" : "newer major";
    return {
      dependency: dep,
      baseline: base,
      detected: detectedOut,
      reason: "major-mismatch",
      message: `${dep}: detected ${detectedOut} (${relation}) differs from verified baseline ${base}`.slice(0, MAX_MESSAGE_CHARS),
    };
  }

  if (compareVersions(parsedDetected, parsedBaseline) < 0) {
    return {
      dependency: dep,
      baseline: base,
      detected: detectedOut,
      reason: "older",
      message: `${dep}: detected ${detectedOut} is older than verified baseline ${base}`.slice(0, MAX_MESSAGE_CHARS),
    };
  }

  return null;
}

function pickDetected(primary: string | null | undefined, fallback?: string | null): string | null {
  if (typeof primary === "string" && primary.trim()) return primary;
  if (typeof fallback === "string" && fallback.trim()) return fallback;
  return null;
}

/**
 * Evaluate non-blocking compatibility warnings across Paseo, backends, and registered agent CLIs.
 * Returns warnings in deterministic order: `paseo`, `herdrCore`, `rex`, `tmux`, then sorted agent ids.
 */
export function checkCompat(input: CompatCheckInput): CompatWarning[] {
  const warnings: CompatWarning[] = [];
  const pushIfWarning = (warning: CompatWarning | null) => {
    if (warning) warnings.push(warning);
  };

  pushIfWarning(
    checkVersionCompat("paseo", UPSTREAM_BASELINES.paseo.version, input.cliVersions?.paseo),
  );
  pushIfWarning(
    checkVersionCompat(
      "herdrCore",
      UPSTREAM_BASELINES.herdrCore.version,
      pickDetected(input.cliVersions?.backends?.herdrCore, input.backends?.herdrCore),
    ),
  );
  pushIfWarning(
    checkVersionCompat(
      "rex",
      UPSTREAM_BASELINES.rex.version,
      pickDetected(input.cliVersions?.backends?.rex, input.backends?.rex),
    ),
  );
  pushIfWarning(
    checkVersionCompat(
      "tmux",
      UPSTREAM_BASELINES.tmux.version,
      pickDetected(input.cliVersions?.backends?.tmux, input.backends?.tmux),
    ),
  );

  const detectedAgents = input.cliVersions?.agents;
  const agentBaselines = input.agentBaselines;
  if (detectedAgents && agentBaselines) {
    for (const id of Object.keys(detectedAgents).sort()) {
      const baseline = agentBaselines[id];
      if (typeof baseline !== "string" || !baseline.trim()) continue;
      pushIfWarning(checkVersionCompat(id, baseline, detectedAgents[id]));
    }
  }

  return warnings;
}
