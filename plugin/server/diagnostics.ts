import { homedir } from "node:os";
import {
  backendHealthReasonSchema,
  diagnosticsSchema,
  HOOK_STATUS_FALLBACK_REASONS,
  sessionHookStateSchema,
  statePollerModeSchema,
  type BackendHealthReason,
  type BackendsHealth,
  type BlockingSubprocess,
  type CliVersions,
  type CompanionStatus,
  type Diagnostics,
  type HookDecisionStats,
  type HookStatusBackendCounts,
  type HookStatusComparison,
  type HookStatusFallbackReasons,
  type HookStatusResolution,
  type InputMode,
  type ObservabilityDiagnostics,
  type PaseoUsageGuard,
  type RecentFreeze,
  type SessionHookStatus,
} from "../shared/rpc.js";
import { stripAnsi } from "./backend/shell-quote.js";
import { checkCompat } from "./compat.js";

const MAX_ERROR_CHARS = 300;
const MAX_SUBPROCESS_CMD_CHARS = 80;
export const MAX_CLI_VERSION_CHARS = 120;
const MAX_RECENT_FREEZES = 10;
const MAX_OBS_MAP_KEYS = 32;
const SAFE_AGENT_CLI_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const SAFE_DIAG_ID_RE = /^[a-z0-9][a-z0-9_.:-]{0,47}$/i;
const SAFE_PANE_ID_RE = /^(?:%\d+|[a-z]{2,8}:[a-z0-9_.:/@%-]{1,54}|[a-z0-9][a-z0-9_-]{0,31})$/i;
const SAFE_TTY_RE = /^\/dev\/[a-zA-Z0-9/_.-]{1,48}$/;
const SAFE_ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const ALLOWED_SESSION_REF_LAYERS: ReadonlySet<string> = new Set([
  "hook",
  "pidRef",
  "liveResume",
  "argv",
  "pidId",
  "fallback",
]);

const HOOK_DISAGREEMENT_CATEGORIES = [
  "hookBlockedScreenIdle",
  "hookWorkingScreenIdle",
  "hookWorkingScreenBlocked",
  "hookIdleScreenWorking",
  "hookIdleScreenBlocked",
  "other",
] as const;

const HOOK_STATUS_BACKENDS = ["tmux", "herdrCore", "rex"] as const;

const safeNonNegInt = (value: unknown): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;

/**
 * Strict integer-only privacy allowlist for `hookStatusComparison`.
 * Always recomputes `comparedSamples`, `agreementRateBps`, and `agreementRatePct` from sanitized
 * `agreements` and `disagreements.total` (never trusting spoofed derived rates or floats), and clamps
 * `totalObservations` to at least `agreements + noData + postApprovalRunning + disagreements.total`.
 */
export function sanitizeHookStatusComparison(
  raw: HookStatusComparison | null | undefined,
): HookStatusComparison | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rawKnown = raw.knownDivergences && typeof raw.knownDivergences === "object" ? raw.knownDivergences : undefined;
  const rawDis = raw.disagreements && typeof raw.disagreements === "object" ? raw.disagreements : undefined;
  const agreements = safeNonNegInt(raw.agreements);
  const noData = safeNonNegInt(raw.noData);
  const transientSkew = safeNonNegInt(raw.transientSkew);
  const postApprovalRunning = safeNonNegInt(rawKnown?.postApprovalRunning);
  const hookBlockedScreenIdle = safeNonNegInt(rawDis?.hookBlockedScreenIdle);
  const hookWorkingScreenIdle = safeNonNegInt(rawDis?.hookWorkingScreenIdle);
  const hookWorkingScreenBlocked = safeNonNegInt(rawDis?.hookWorkingScreenBlocked);
  const hookIdleScreenWorking = safeNonNegInt(rawDis?.hookIdleScreenWorking);
  const hookIdleScreenBlocked = safeNonNegInt(rawDis?.hookIdleScreenBlocked);
  const other = safeNonNegInt(rawDis?.other);
  const categorySum =
    hookBlockedScreenIdle +
    hookWorkingScreenIdle +
    hookWorkingScreenBlocked +
    hookIdleScreenWorking +
    hookIdleScreenBlocked +
    other;
  const totalDisagreements = Math.max(safeNonNegInt(rawDis?.total), categorySum);
  const comparedSamples = agreements + totalDisagreements;
  const totalObservations = Math.max(
    safeNonNegInt(raw.totalObservations),
    agreements + noData + postApprovalRunning + totalDisagreements,
  );
  const agreementRateBps =
    comparedSamples > 0
      ? Number((BigInt(agreements) * 10_000n) / BigInt(comparedSamples))
      : undefined;
  const agreementRatePct =
    comparedSamples > 0
      ? Number((BigInt(agreements) * 100n) / BigInt(comparedSamples))
      : undefined;
  return {
    totalObservations,
    comparedSamples,
    ...(agreementRateBps !== undefined ? { agreementRateBps } : {}),
    ...(agreementRatePct !== undefined ? { agreementRatePct } : {}),
    agreements,
    noData,
    transientSkew,
    knownDivergences: {
      postApprovalRunning,
    },
    disagreements: {
      total: totalDisagreements,
      hookBlockedScreenIdle,
      hookWorkingScreenIdle,
      hookWorkingScreenBlocked,
      hookIdleScreenWorking,
      hookIdleScreenBlocked,
      other,
    },
  };
}

/**
 * Formats a compact, single-line privacy-safe summary of `hookStatusComparison` suitable for
 * `paseo plugin logs paseo-mux`. Sanitizes every field through the integer allowlist first.
 */
export function formatHookStatusComparisonSummary(comparison: HookStatusComparison): string {
  const sanitized = sanitizeHookStatusComparison(comparison);
  const agreements = sanitized?.agreements ?? 0;
  const noData = sanitized?.noData ?? 0;
  const transientSkew = sanitized?.transientSkew ?? 0;
  const postApprovalRunning = sanitized?.knownDivergences.postApprovalRunning ?? 0;
  const totalObservations = sanitized?.totalObservations ?? 0;
  const comparedSamples = sanitized?.comparedSamples ?? 0;
  const agreementRateBps = sanitized?.agreementRateBps;
  const totalDisagreements = sanitized?.disagreements.total ?? 0;

  let agreementText: string;
  if (comparedSamples === 0 || agreementRateBps === undefined) {
    agreementText = "n/a (0/0)";
  } else {
    const whole = Math.floor(agreementRateBps / 100);
    const frac = String(agreementRateBps % 100).padStart(2, "0");
    agreementText = `${whole}.${frac}% (${agreements}/${comparedSamples})`;
  }

  let disagreementText = String(totalDisagreements);
  if (sanitized && totalDisagreements > 0) {
    const nonZero = HOOK_DISAGREEMENT_CATEGORIES
      .filter((key) => sanitized.disagreements[key] > 0)
      .map((key) => `${key}=${sanitized.disagreements[key]}`);
    if (nonZero.length > 0) {
      disagreementText = `${totalDisagreements} (${nonZero.join(", ")})`;
    }
  }

  return `[paseo-mux] hookStatusComparison: agreement=${agreementText} total=${totalObservations} noData=${noData} transientSkew=${transientSkew} postApprovalRunning=${postApprovalRunning} disagreements=${disagreementText}`;
}

/**
 * Strict integer-only privacy allowlist for `hookStatusResolution`.
 * Recomputes `fallback = sum(fallbackReasons)` and `total = hookHit + fallback` from sanitized
 * non-negative integers (never trusting spoofed totals, floats, or stray fields), omits zero-count
 * backends from `byBackend`, and returns `undefined` when `total === 0`.
 */
export function sanitizeHookStatusResolution(
  raw: HookStatusResolution | null | undefined,
): HookStatusResolution | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const hookHit = safeNonNegInt(raw.hookHit);
  const rawReasons =
    raw.fallbackReasons && typeof raw.fallbackReasons === "object"
      ? (raw.fallbackReasons as Record<string, unknown>)
      : undefined;
  const fallbackReasons = {} as Record<keyof HookStatusFallbackReasons, number>;
  let fallback = 0;
  for (const reason of HOOK_STATUS_FALLBACK_REASONS) {
    const count = safeNonNegInt(rawReasons?.[reason]);
    fallbackReasons[reason] = count;
    fallback += count;
  }
  const total = hookHit + fallback;
  if (total === 0) return undefined;

  let byBackend: HookStatusResolution["byBackend"];
  if (raw.byBackend && typeof raw.byBackend === "object") {
    const rawByBackend = raw.byBackend as Record<string, unknown>;
    const cleaned: NonNullable<HookStatusResolution["byBackend"]> = {};
    let hasBackend = false;
    for (const backend of HOOK_STATUS_BACKENDS) {
      const entry = rawByBackend[backend];
      if (!entry || typeof entry !== "object") continue;
      const entryObj = entry as Partial<HookStatusBackendCounts>;
      const backendHookHit = safeNonNegInt(entryObj.hookHit);
      const backendFallback = safeNonNegInt(entryObj.fallback);
      if (backendHookHit + backendFallback === 0) continue;
      cleaned[backend] = { hookHit: backendHookHit, fallback: backendFallback };
      hasBackend = true;
    }
    if (hasBackend) byBackend = cleaned;
  }

  return {
    total,
    hookHit,
    fallback,
    fallbackReasons,
    ...(byBackend ? { byBackend } : {}),
  };
}

/**
 * Formats a compact, single-line privacy-safe summary of `hookStatusResolution` suitable for
 * `paseo plugin logs paseo-mux`. Sanitizes every field through the integer allowlist first.
 */
export function formatHookStatusResolutionSummary(resolution: HookStatusResolution): string {
  const sanitized = sanitizeHookStatusResolution(resolution);
  if (!sanitized) {
    return "[paseo-mux] hookStatusResolution: hit=0/0 (n/a) fallback=0";
  }
  const hitRateBps = Number((BigInt(sanitized.hookHit) * 10_000n) / BigInt(sanitized.total));
  const whole = Math.floor(hitRateBps / 100);
  const frac = String(hitRateBps % 100).padStart(2, "0");
  const hitPctText = `${whole}.${frac}%`;

  let fallbackText = String(sanitized.fallback);
  if (sanitized.fallback > 0) {
    const nonZero = HOOK_STATUS_FALLBACK_REASONS
      .filter((reason) => sanitized.fallbackReasons[reason] > 0)
      .map((reason) => `${reason}=${sanitized.fallbackReasons[reason]}`);
    if (nonZero.length > 0) {
      fallbackText = `${sanitized.fallback} (${nonZero.join(", ")})`;
    }
  }

  let backendsText = "";
  if (sanitized.byBackend) {
    const parts: string[] = [];
    for (const backend of HOOK_STATUS_BACKENDS) {
      const counts = sanitized.byBackend[backend];
      if (!counts) continue;
      const backendTotal = counts.hookHit + counts.fallback;
      if (backendTotal > 0) {
        parts.push(`${backend}=${counts.hookHit}/${backendTotal}`);
      }
    }
    if (parts.length > 0) {
      backendsText = ` byBackend=[${parts.join(", ")}]`;
    }
  }

  return `[paseo-mux] hookStatusResolution: hit=${sanitized.hookHit}/${sanitized.total} (${hitPctText}) fallback=${fallbackText}${backendsText}`;
}

export interface DiagnosticsInput {
  pluginVersion: string;
  nodeVersion?: string | null;
  piEnabled: boolean;
  enabledHarnesses?: Readonly<Record<string, boolean>>;
  backend: { connected: boolean; version: string | null; error: string | null };
  companion: CompanionStatus;
  companions?: Readonly<Record<string, CompanionStatus>>;
  sessionHooks?: Readonly<Record<string, SessionHookStatus>>;
  paseoUsageGuard?: PaseoUsageGuard;
  backends?: BackendsHealth;
  cliVersions?: CliVersions;
  /** Verified CLI baselines declared by registered adapters, keyed by adapter id. */
  agentBaselines?: Readonly<Record<string, string>>;
  /** Optional tmux-only hook-vs-screen shadow comparison counters (strictly allowlisted integers). */
  hookStatusComparison?: HookStatusComparison | null;
  /** Optional opt-in hook-first status path & fallback-reason counters (strictly allowlisted integers). */
  hookStatusResolution?: HookStatusResolution | null;
  /** Optional synchronous hook approval decision counters (strictly allowlisted integers). */
  hookDecisions?: HookDecisionStats | null;
  /** Optional privacy-safe observability counters and bounded summaries (strictly allowlisted). */
  observability?: ObservabilityDiagnostics | null;
  agents: readonly {
    paneId: string;
    inputReady: boolean | null;
    inputMode?: InputMode | null;
    blockingSubprocess?: BlockingSubprocess | null;
    agent?: string | null;
    status?: string;
    plain?: boolean;
    pid?: number | null;
    tty?: string | null;
    finishedUnseen?: boolean;
    sessionRefLayer?: string | null;
  }[];
  /** The home directory to abbreviate to `~`; defaults to the real one. Injected by tests. */
  home?: string;
}

function stripControlChars(line: string): string {
  let out = "";
  for (let i = 0; i < line.length; i++) {
    const code = line.charCodeAt(i);
    if (code === 0x09) out += " ";
    else if (code >= 0x20 && code !== 0x7f) out += line[i]!;
  }
  return out;
}

/**
 * Normalize a CLI `--version` / `-V` output to its first non-empty trimmed line, stripped of ANSI
 * escape sequences and control characters, with the home directory abbreviated to `~` before
 * capping to `MAX_CLI_VERSION_CHARS` (120). Returns `null` for blank or non-string inputs.
 */
export function sanitizeCliVersion(raw: string | null | undefined, home: string = homedir()): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = stripAnsi(raw);
  for (const line of cleaned.split(/\r?\n/)) {
    const single = stripControlChars(line).trim();
    if (!single) continue;
    return abbreviateHome(single, home).slice(0, MAX_CLI_VERSION_CHARS);
  }
  return null;
}

/**
 * Replace each occurrence of the home directory with `~`, so a pasted report shows the home directory as `~`.
 * Only whole path segments match: `/Users/bobby` is not under `/Users/bob`, and `/mnt/Users/bob` isn't either.
 * A path segment ends at `/`, whitespace, a quote, a closing bracket or one of `:;,|>`; a `.` ends it only at the
 * end of the text or before whitespace (a sentence full stop), so `/Users/bob.old` stays a different directory.
 * The match is case-sensitive (a case-insensitive one would redact a different directory on a case-sensitive
 * volume), and it does not rewrite `file://` URLs or `/System/Volumes/Data/...` firmlink paths.
 */
export function abbreviateHome(text: string, home: string): string {
  const root = home.replace(/\/+$/, "");
  if (root === "") return text;
  const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`(?<![\\w.\\-/])${escaped}(?=$|[/\\s'"\`:;,|>)\\]}]|\\.(?:$|\\s))`, "g"), "~");
}

/**
 * The bug-report object. Every field is copied by name, so nothing else on the inputs (prompts, titles,
 * working folders, environment values, file contents) can reach the output, whatever the inputs carry.
 */
export function buildDiagnostics(input: DiagnosticsInput): Diagnostics {
  const home = input.home ?? homedir();
  const short = (text: string) => abbreviateHome(text, home);
  const sanitizeBlockingSubprocess = (raw: BlockingSubprocess | null | undefined): BlockingSubprocess | undefined => {
    if (!raw || typeof raw.command !== "string") return undefined;
    const cleaned = stripControlChars(stripAnsi(raw.command)).trim();
    if (!cleaned) return undefined;
    const command = short(cleaned).slice(0, MAX_SUBPROCESS_CMD_CHARS);
    if (!command) return undefined;
    const elapsedSec =
      typeof raw.elapsedSec === "number" && Number.isSafeInteger(raw.elapsedSec) && raw.elapsedSec >= 0
        ? raw.elapsedSec
        : null;
    return { command, elapsedSec };
  };
  const sanitizeOptionalId = (value: unknown): string | undefined =>
    typeof value === "string" && SAFE_DIAG_ID_RE.test(value) ? value : undefined;
  const sanitizeNullableId = (value: unknown): string | null | undefined => {
    if (value === null) return null;
    return sanitizeOptionalId(value);
  };
  const sanitizeNullableTty = (value: unknown): string | null | undefined => {
    if (value === null) return null;
    if (typeof value === "string" && SAFE_TTY_RE.test(value) && !value.includes("..")) return value;
    return undefined;
  };
  const sanitizeNullablePid = (value: unknown): number | null | undefined => {
    if (value === null) return null;
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
    return undefined;
  };
  const sanitizeNullableSessionRefLayer = (value: unknown): string | null | undefined => {
    if (value === null) return null;
    if (typeof value === "string" && ALLOWED_SESSION_REF_LAYERS.has(value)) return value;
    return undefined;
  };
  const agents = input.agents.map((agent) => {
    const mode: InputMode | null =
      agent.inputMode !== undefined
        ? agent.inputMode
        : agent.inputReady === true
          ? "companion"
          : agent.inputReady === false
            ? "readonly"
            : null;
    const blockingSubprocess = sanitizeBlockingSubprocess(agent.blockingSubprocess);
    const sanitizedAgent = sanitizeNullableId(agent.agent);
    const sanitizedStatus = sanitizeOptionalId(agent.status);
    const sanitizedPid = sanitizeNullablePid(agent.pid);
    const sanitizedTty = sanitizeNullableTty(agent.tty);
    const sanitizedLayer = sanitizeNullableSessionRefLayer(agent.sessionRefLayer);
    return {
      paneId: agent.paneId,
      inputReady: mode === null ? null : mode === "companion",
      inputMode: mode,
      ...(blockingSubprocess ? { blockingSubprocess } : {}),
      ...(sanitizedAgent !== undefined ? { agent: sanitizedAgent } : {}),
      ...(sanitizedStatus !== undefined ? { status: sanitizedStatus } : {}),
      ...(typeof agent.plain === "boolean" ? { plain: agent.plain } : {}),
      ...(sanitizedPid !== undefined ? { pid: sanitizedPid } : {}),
      ...(sanitizedTty !== undefined ? { tty: sanitizedTty } : {}),
      ...(typeof agent.finishedUnseen === "boolean" ? { finishedUnseen: agent.finishedUnseen } : {}),
      ...(sanitizedLayer !== undefined ? { sessionRefLayer: sanitizedLayer } : {}),
    };
  });
  const nodeVersion = input.nodeVersion !== undefined ? sanitizeCliVersion(input.nodeVersion, home) : undefined;
  const shortCompanion = (entry: CompanionStatus): CompanionStatus =>
    entry.path === undefined ? { state: entry.state } : { state: entry.state, path: short(entry.path) };
  const companions = input.companions
    ? Object.fromEntries(Object.entries(input.companions).map(([id, entry]) => [id, shortCompanion(entry)]))
    : undefined;
  const sessionHooks: Record<string, SessionHookStatus> | undefined =
    input.sessionHooks && typeof input.sessionHooks === "object"
      ? (() => {
          const out: Record<string, SessionHookStatus> = {};
          for (const [id, entry] of Object.entries(input.sessionHooks)) {
            if (!SAFE_AGENT_CLI_ID_RE.test(id)) continue;
            if (!entry || typeof entry !== "object") continue;
            const state = sessionHookStateSchema.safeParse(entry.state);
            if (!state.success || typeof entry.available !== "boolean") continue;
            out[id] = { state: state.data, available: entry.available };
          }
          return out;
        })()
      : undefined;
  const enabledHarnesses = input.enabledHarnesses
    ? Object.fromEntries(Object.entries(input.enabledHarnesses).filter(([, v]) => typeof v === "boolean"))
    : undefined;
  const paseoUsageGuard = input.paseoUsageGuard
    ? {
        configPath: short(input.paseoUsageGuard.configPath),
        usageEnabled: input.paseoUsageGuard.usageEnabled,
        safe: input.paseoUsageGuard.safe,
        warning: input.paseoUsageGuard.warning,
      }
    : undefined;
  const copyHealthMeta = (entry: {
    reason?: BackendHealthReason;
    configured?: boolean;
    wasAvailable?: boolean;
  }) => {
    const parsedReason = entry.reason !== undefined ? backendHealthReasonSchema.safeParse(entry.reason) : null;
    return {
      ...(parsedReason?.success ? { reason: parsedReason.data } : {}),
      ...(typeof entry.configured === "boolean" ? { configured: entry.configured } : {}),
      ...(typeof entry.wasAvailable === "boolean" ? { wasAvailable: entry.wasAvailable } : {}),
    };
  };
  const backends = input.backends
    ? {
        mode: input.backends.mode,
        ...(input.backends.herdrCore
          ? {
              herdrCore: {
                enabled: input.backends.herdrCore.enabled,
                available: input.backends.herdrCore.available,
                ...copyHealthMeta(input.backends.herdrCore),
                version: input.backends.herdrCore.version,
                terminals: input.backends.herdrCore.terminals,
                ...(input.backends.herdrCore.remoteTerminals !== undefined
                  ? { remoteTerminals: input.backends.herdrCore.remoteTerminals }
                  : {}),
                error: input.backends.herdrCore.error === null ? null : short(input.backends.herdrCore.error).slice(0, MAX_ERROR_CHARS),
              },
            }
          : {}),
        tmux: {
          enabled: input.backends.tmux.enabled,
          available: input.backends.tmux.available,
          ...copyHealthMeta(input.backends.tmux),
          version: input.backends.tmux.version,
          sessions: input.backends.tmux.sessions,
          error: input.backends.tmux.error === null ? null : short(input.backends.tmux.error).slice(0, MAX_ERROR_CHARS),
        },
        ...(input.backends.rex
          ? {
              rex: {
                enabled: input.backends.rex.enabled,
                available: input.backends.rex.available,
                ...copyHealthMeta(input.backends.rex),
                version: input.backends.rex.version,
                sessions: input.backends.rex.sessions,
                ...(input.backends.rex.remoteSessions !== undefined
                  ? { remoteSessions: input.backends.rex.remoteSessions }
                  : {}),
                error: input.backends.rex.error === null ? null : short(input.backends.rex.error).slice(0, MAX_ERROR_CHARS),
              },
            }
          : {}),
      }
    : undefined;
  const cliVersions: CliVersions | undefined = input.cliVersions
    ? {
        ...(input.cliVersions.paseo !== undefined ? { paseo: sanitizeCliVersion(input.cliVersions.paseo, home) } : {}),
        backends: {
          herdrCore: sanitizeCliVersion(input.cliVersions.backends?.herdrCore, home),
          rex: sanitizeCliVersion(input.cliVersions.backends?.rex, home),
          tmux: sanitizeCliVersion(input.cliVersions.backends?.tmux, home),
        },
        agents: (() => {
          const out: Record<string, string | null> = {};
          const rawAgents = input.cliVersions.agents;
          if (rawAgents && typeof rawAgents === "object") {
            for (const [id, value] of Object.entries(rawAgents)) {
              if (!SAFE_AGENT_CLI_ID_RE.test(id)) continue;
              if (value !== null && typeof value !== "string") continue;
              out[id] = sanitizeCliVersion(value, home);
            }
          }
          return out;
        })(),
      }
    : undefined;
  const compatWarnings = checkCompat({
    ...(cliVersions ? { cliVersions } : {}),
    ...(backends
      ? {
          backends: {
            herdrCore: sanitizeCliVersion(backends.herdrCore?.version, home),
            rex: sanitizeCliVersion(backends.rex?.version, home),
            tmux: sanitizeCliVersion(backends.tmux.version, home),
          },
        }
      : {}),
    ...(input.agentBaselines ? { agentBaselines: input.agentBaselines } : {}),
  });
  const hookStatusComparison = sanitizeHookStatusComparison(input.hookStatusComparison);
  const hookStatusResolution = sanitizeHookStatusResolution(input.hookStatusResolution);
  const hookDecisions: HookDecisionStats | undefined = (() => {
    const raw = input.hookDecisions;
    if (!raw || typeof raw !== "object") return undefined;
    const stats: HookDecisionStats = {
      active: safeNonNegInt(raw.active),
      admitted: safeNonNegInt(raw.admitted),
      allowed: safeNonNegInt(raw.allowed),
      denied: safeNonNegInt(raw.denied),
      fallbacks: safeNonNegInt(raw.fallbacks),
      cancelled: safeNonNegInt(raw.cancelled),
      expired: safeNonNegInt(raw.expired),
      disconnected: safeNonNegInt(raw.disconnected),
      uncertain: safeNonNegInt(raw.uncertain),
      capacityRejected: safeNonNegInt(raw.capacityRejected),
    };
    const total =
      stats.active +
      stats.admitted +
      stats.allowed +
      stats.denied +
      stats.fallbacks +
      stats.cancelled +
      stats.expired +
      stats.disconnected +
      stats.uncertain +
      stats.capacityRejected;
    return total > 0 ? stats : undefined;
  })();
  const sanitizeCodeCounts = (raw: unknown): Record<string, number> | undefined => {
    if (!raw || typeof raw !== "object") return undefined;
    const out: Record<string, number> = {};
    let count = 0;
    for (const [key, value] of Object.entries(raw)) {
      if (count >= MAX_OBS_MAP_KEYS) break;
      if (!SAFE_DIAG_ID_RE.test(key)) continue;
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) continue;
      out[key] = value;
      count += 1;
    }
    return count > 0 ? out : undefined;
  };
  const observability: ObservabilityDiagnostics | undefined = (() => {
    const raw = input.observability;
    if (!raw || typeof raw !== "object") return undefined;
    const out: ObservabilityDiagnostics = {};
    if (raw.delivery && typeof raw.delivery === "object") {
      const byReason = sanitizeCodeCounts(raw.delivery.byReason);
      out.delivery = {
        accepted: safeNonNegInt(raw.delivery.accepted),
        notWritten: safeNonNegInt(raw.delivery.notWritten),
        writtenNotSubmitted: safeNonNegInt(raw.delivery.writtenNotSubmitted),
        deliveryUncertain: safeNonNegInt(raw.delivery.deliveryUncertain),
        ...(byReason ? { byReason } : {}),
      };
    }
    if (raw.sessions && typeof raw.sessions === "object") {
      let recentFreezes: RecentFreeze[] | undefined;
      if (Array.isArray(raw.sessions.recentFreezes)) {
        const cleaned: RecentFreeze[] = [];
        for (const item of raw.sessions.recentFreezes) {
          if (cleaned.length >= MAX_RECENT_FREEZES) break;
          if (!item || typeof item !== "object") continue;
          if (typeof item.at !== "string" || !SAFE_ISO_TIMESTAMP_RE.test(item.at)) continue;
          if (typeof item.paneId !== "string" || !SAFE_PANE_ID_RE.test(item.paneId)) continue;
          if (typeof item.adapter !== "string" || !SAFE_AGENT_CLI_ID_RE.test(item.adapter)) continue;
          if (typeof item.reason !== "string" || !SAFE_DIAG_ID_RE.test(item.reason)) continue;
          cleaned.push({
            at: item.at,
            paneId: item.paneId,
            adapter: item.adapter,
            reason: item.reason,
          });
        }
        if (cleaned.length > 0) recentFreezes = cleaned;
      }
      out.sessions = {
        active: safeNonNegInt(raw.sessions.active),
        readonly: safeNonNegInt(raw.sessions.readonly),
        connected: safeNonNegInt(raw.sessions.connected),
        disconnected: safeNonNegInt(raw.sessions.disconnected),
        freezes: safeNonNegInt(raw.sessions.freezes),
        transientDisconnects: safeNonNegInt(raw.sessions.transientDisconnects),
        ...(recentFreezes ? { recentFreezes } : {}),
      };
    }
    if (raw.dedup && typeof raw.dedup === "object") {
      out.dedup = {
        merged: safeNonNegInt(raw.dedup.merged),
        keptTtyNull: safeNonNegInt(raw.dedup.keptTtyNull),
        keptProbeTimeout: safeNonNegInt(raw.dedup.keptProbeTimeout),
        keptProbeError: safeNonNegInt(raw.dedup.keptProbeError),
        keptIdentityMismatch: safeNonNegInt(raw.dedup.keptIdentityMismatch),
        partialListFailures: safeNonNegInt(raw.dedup.partialListFailures),
        rexRemoteEvictions: safeNonNegInt(raw.dedup.rexRemoteEvictions),
      };
    }
    if (raw.sessionRef && typeof raw.sessionRef === "object") {
      const layers =
        raw.sessionRef.resolvedByLayer && typeof raw.sessionRef.resolvedByLayer === "object"
          ? raw.sessionRef.resolvedByLayer
          : undefined;
      const misses = sanitizeCodeCounts(raw.sessionRef.misses);
      out.sessionRef = {
        resolvedByLayer: {
          hook: safeNonNegInt(layers?.hook),
          pidRef: safeNonNegInt(layers?.pidRef),
          liveResume: safeNonNegInt(layers?.liveResume),
          argv: safeNonNegInt(layers?.argv),
          pidId: safeNonNegInt(layers?.pidId),
          fallback: safeNonNegInt(layers?.fallback),
        },
        ...(misses ? { misses } : {}),
      };
    }
    if (raw.transcript && typeof raw.transcript === "object") {
      out.transcript = {
        unusableUnsafe: safeNonNegInt(raw.transcript.unusableUnsafe),
        unusableOversized: safeNonNegInt(raw.transcript.unusableOversized),
        parseErrors: safeNonNegInt(raw.transcript.parseErrors),
        scanBudgetHits: safeNonNegInt(raw.transcript.scanBudgetHits),
        deferredAttachFailures: safeNonNegInt(raw.transcript.deferredAttachFailures),
        bindFallbackFlushes: safeNonNegInt(raw.transcript.bindFallbackFlushes),
      };
    }
    if (raw.unseen && typeof raw.unseen === "object") {
      const parsedMode =
        raw.unseen.pollerMode !== undefined ? statePollerModeSchema.safeParse(raw.unseen.pollerMode) : null;
      const rawTriggers =
        raw.unseen.triggers && typeof raw.unseen.triggers === "object" ? raw.unseen.triggers : undefined;
      out.unseen = {
        ...(parsedMode?.success ? { pollerMode: parsedMode.data } : {}),
        activeViewerLeases: safeNonNegInt(raw.unseen.activeViewerLeases),
        activeSubscriptionLeases: safeNonNegInt(raw.unseen.activeSubscriptionLeases),
        unseenCount: safeNonNegInt(raw.unseen.unseenCount),
        negativeCacheHits: safeNonNegInt(raw.unseen.negativeCacheHits),
        negativeCacheSize: safeNonNegInt(raw.unseen.negativeCacheSize),
        ...(rawTriggers
          ? {
              triggers: {
                statusCompleted: safeNonNegInt(rawTriggers.statusCompleted),
                seqCompleted: safeNonNegInt(rawTriggers.seqCompleted),
                assistantCompleted: safeNonNegInt(rawTriggers.assistantCompleted),
                markTurnCompleted: safeNonNegInt(rawTriggers.markTurnCompleted),
              },
            }
          : {}),
      };
    }
    if (raw.approvals && typeof raw.approvals === "object") {
      const rawRefusals =
        raw.approvals.screenRefusals && typeof raw.approvals.screenRefusals === "object"
          ? raw.approvals.screenRefusals
          : undefined;
      const rawDecisions =
        raw.approvals.hookDecisions && typeof raw.approvals.hookDecisions === "object"
          ? raw.approvals.hookDecisions
          : undefined;
      const rawFallbacks =
        raw.approvals.hookFallbacks && typeof raw.approvals.hookFallbacks === "object"
          ? raw.approvals.hookFallbacks
          : undefined;
      const rawConfirmations =
        raw.approvals.hookConfirmations && typeof raw.approvals.hookConfirmations === "object"
          ? raw.approvals.hookConfirmations
          : undefined;
      const blindCards = safeNonNegInt(raw.approvals.blindCards);
      const degradedByReason = sanitizeCodeCounts(raw.approvals.degradedByReason);
      const refusalTotal = safeNonNegInt(rawRefusals?.total);
      const refusalByCode = sanitizeCodeCounts(rawRefusals?.byCode);
      const hookRequests = safeNonNegInt(raw.approvals.hookRequests);
      const hookDecisionsAllow = safeNonNegInt(rawDecisions?.allow);
      const hookDecisionsDeny = safeNonNegInt(rawDecisions?.deny);
      const hookDecisionsUncertain = safeNonNegInt(rawDecisions?.uncertain);
      const fallbackTotal = safeNonNegInt(rawFallbacks?.total);
      const fallbackByReason = sanitizeCodeCounts(rawFallbacks?.byReason);
      const confirmed = safeNonNegInt(rawConfirmations?.confirmed);
      const unconfirmed = safeNonNegInt(rawConfirmations?.unconfirmed);
      const contradicted = safeNonNegInt(rawConfirmations?.contradicted);
      const hasAny =
        blindCards > 0 ||
        degradedByReason !== undefined ||
        refusalTotal > 0 ||
        refusalByCode !== undefined ||
        hookRequests > 0 ||
        hookDecisionsAllow > 0 ||
        hookDecisionsDeny > 0 ||
        hookDecisionsUncertain > 0 ||
        fallbackTotal > 0 ||
        fallbackByReason !== undefined ||
        confirmed > 0 ||
        unconfirmed > 0 ||
        contradicted > 0;
      if (hasAny) {
        out.approvals = {
          blindCards,
          ...(degradedByReason ? { degradedByReason } : {}),
          screenRefusals: {
            total: refusalTotal,
            ...(refusalByCode ? { byCode: refusalByCode } : {}),
          },
          hookRequests,
          hookDecisions: {
            allow: hookDecisionsAllow,
            deny: hookDecisionsDeny,
            uncertain: hookDecisionsUncertain,
          },
          hookFallbacks: {
            total: fallbackTotal,
            ...(fallbackByReason ? { byReason: fallbackByReason } : {}),
          },
          hookConfirmations: {
            confirmed,
            unconfirmed,
            contradicted,
          },
        };
      }
    }
    if (raw.hookStatus && typeof raw.hookStatus === "object") {
      const fallbacksByReason = sanitizeCodeCounts(raw.hookStatus.fallbacksByReason);
      const validationRejections = sanitizeCodeCounts(raw.hookStatus.validationRejections);
      const sustainedDisagreements = sanitizeCodeCounts(raw.hookStatus.sustainedDisagreements);
      out.hookStatus = {
        applied: safeNonNegInt(raw.hookStatus.applied),
        fallbacks: safeNonNegInt(raw.hookStatus.fallbacks),
        ...(fallbacksByReason ? { fallbacksByReason } : {}),
        ...(validationRejections ? { validationRejections } : {}),
        ...(sustainedDisagreements ? { sustainedDisagreements } : {}),
      };
    }
    return Object.keys(out).length > 0 ? out : undefined;
  })();
  return diagnosticsSchema.parse({
    pluginVersion: input.pluginVersion,
    ...(nodeVersion !== undefined ? { nodeVersion } : {}),
    piEnabled: input.piEnabled,
    ...(enabledHarnesses ? { enabledHarnesses } : {}),
    backend: {
      connected: input.backend.connected,
      version: input.backend.version,
      error: input.backend.error === null ? null : short(input.backend.error).slice(0, MAX_ERROR_CHARS),
    },
    companion: shortCompanion(input.companion),
    ...(companions ? { companions } : {}),
    ...(sessionHooks ? { sessionHooks } : {}),
    ...(paseoUsageGuard ? { paseoUsageGuard } : {}),
    ...(backends ? { backends } : {}),
    ...(cliVersions ? { cliVersions } : {}),
    ...(compatWarnings.length > 0 ? { compatWarnings } : {}),
    ...(hookStatusComparison ? { hookStatusComparison } : {}),
    ...(hookStatusResolution ? { hookStatusResolution } : {}),
    ...(hookDecisions ? { hookDecisions } : {}),
    ...(observability ? { observability } : {}),
    agents,
    counts: {
      agents: agents.length,
      inputReady: agents.filter((agent) => agent.inputMode === "companion").length,
      degraded: agents.filter((agent) => agent.inputMode === "degraded").length,
      readOnly: agents.filter((agent) => agent.inputMode === "readonly").length,
      unknown: agents.filter((agent) => agent.inputMode === null).length,
    },
  });
}
