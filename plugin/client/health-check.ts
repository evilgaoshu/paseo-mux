import { isExperimentalBackend, isExperimentalHarness } from "../shared/experimental.js";
import {
  HOOK_STATUS_FALLBACK_REASONS,
  type BackendHealthReason,
  type BackendKind,
  type CompanionStatus,
  type Diagnostics,
  type HookStatusComparison,
  type HookStatusResolution,
  type SessionHookStatus,
} from "../shared/rpc.js";
import {
  backendModeLabel,
  classifyBackendHealth,
  formatUnavailableBackendDetail,
  type BackendStatusLabel,
} from "./backend-health.js";
import type { StatusTone } from "./helpers.js";
import { usageGuardBanner } from "./helpers-backend.js";
import type { CompanionAction } from "./helpers-companion.js";

/** Manual copyable command for installing or updating optional agent session hooks (never executed automatically). */
export const SESSION_HOOK_INSTALL_COMMAND = "node plugin/scripts/install-tmux-hooks.mjs --optional";

/** Points users at the in-app installer before the CLI fallback command. */
export const SESSION_HOOK_INSTALL_HINT =
  "Install or update it from Settings → Plugins → Mux → Session hooks, or run this command:";

const SESSION_HOOK_EXPLANATION =
  "When multiple agents share one folder, the hook lets Mux match each pane to the right transcript. Mux still works without it.";

const KNOWN_AGENT_ORDER = ["claude", "codex", "agy", "pi"] as const;
const KNOWN_AGENT_LABELS: Readonly<Record<string, string>> = {
  claude: "Claude Code",
  codex: "Codex",
  agy: "Antigravity",
  pi: "Pi",
};
const NON_AGENT_DEPENDENCIES = new Set(["paseo", "herdrCore", "rex", "tmux"]);

export interface HealthCheckEnvironmentRow {
  readonly id: "plugin" | "paseo" | "node";
  readonly label: string;
  readonly version: string | null;
  readonly statusLabel: string;
  readonly tone: StatusTone;
  readonly warnings: readonly string[];
}

export interface HealthCheckBackendRow {
  readonly backend: BackendKind;
  readonly label: string;
  readonly experimental: boolean;
  readonly version: string | null;
  readonly statusLabel: BackendStatusLabel;
  readonly tone: Extract<StatusTone, "success" | "warning" | "danger" | "muted">;
  readonly detail: string | null;
  readonly warnings: readonly string[];
  readonly hint: string | null;
  readonly isError: boolean;
  readonly isWarning: boolean;
}

export interface HealthCheckBackendsGroup {
  readonly allUnreachable: boolean;
  readonly unreachableError: string | null;
  readonly modeLabel: string | null;
  readonly rows: readonly HealthCheckBackendRow[];
}

export interface HealthCheckCompanionItem {
  readonly state: CompanionStatus["state"];
  readonly label: string;
  readonly tone: Extract<StatusTone, "success" | "warning" | "danger">;
  readonly path: string | null;
  readonly action: CompanionAction | null;
  readonly actionLabel: "Install" | "Update" | "Replace" | null;
  readonly requiresConfirmation: boolean;
  readonly hint: string | null;
}

export interface HealthCheckSessionHookItem {
  readonly state: SessionHookStatus["state"];
  readonly label: string;
  readonly tone: Extract<StatusTone, "success" | "warning" | "muted">;
  readonly explanation: string | null;
  readonly command: string | null;
  readonly restartNote: string | null;
  readonly hint: string | null;
  readonly showCommand: boolean;
}

export interface HealthCheckAgentRow {
  readonly id: string;
  readonly label: string;
  readonly experimental: boolean;
  readonly enabled: boolean;
  readonly statusLabel: string;
  readonly tone: Extract<StatusTone, "success" | "warning" | "danger" | "muted">;
  readonly cliVersionText: string | null;
  readonly compatWarnings: readonly string[];
  readonly companion: HealthCheckCompanionItem | null;
  readonly sessionHook: HealthCheckSessionHookItem | null;
}

export interface HealthCheckConfigurationItem {
  readonly id: "paseo-usage-polling" | "hook-status-comparison" | "hook-status-resolution";
  readonly label: string;
  readonly statusLabel: string;
  readonly tone: Extract<StatusTone, "success" | "warning" | "muted">;
  readonly detail: string | null;
  readonly action: "disable" | null;
}

export interface HealthCheckReport {
  readonly environment: readonly HealthCheckEnvironmentRow[];
  readonly backends: HealthCheckBackendsGroup;
  readonly agents: readonly HealthCheckAgentRow[];
  readonly configuration: readonly HealthCheckConfigurationItem[];
}

function warningsForDependency(diagnostics: Diagnostics, dependency: string): string[] {
  return (diagnostics.compatWarnings ?? [])
    .filter((warning) => warning.dependency === dependency)
    .map((warning) => warning.message);
}

function backendTroubleshootingHint(
  backend: BackendKind,
  reason: BackendHealthReason | undefined,
): string {
  if (reason === "not_installed") {
    switch (backend) {
      case "herdr-core":
        return "Install herdr-core (hc), or switch Backend mode in Mux settings.";
      case "rex":
        return "Install Rex, set Rex binary path, or switch Backend mode in Mux settings.";
      case "tmux":
        return "Install tmux, or switch Backend mode in Mux settings.";
    }
  }
  if (reason === "not_running") {
    switch (backend) {
      case "herdr-core":
        return "Start herdr-core manually (Mux never auto-starts backends), or check the socket path.";
      case "rex":
        return "Start the Rex server manually (Mux never auto-starts backends).";
      case "tmux":
        return "Start a tmux session manually, or check that tmux is accessible.";
    }
  }
  switch (backend) {
    case "herdr-core":
      return "Check the herdr-core socket path and daemon status. See Troubleshooting for help.";
    case "rex":
      return "Check the Rex binary path and server status. See Troubleshooting for help.";
    case "tmux":
      return "Check that tmux runs cleanly in your shell. See Troubleshooting for help.";
  }
}

function formatBackendCountDetail(
  count: number,
  unit: "terminal" | "session",
  remoteCount?: number,
): string {
  const plural = count === 1 ? unit : `${unit}s`;
  const remoteSuffix = remoteCount && remoteCount > 0 ? ` (+${remoteCount} remote)` : "";
  return `${count} ${plural}${remoteSuffix}`;
}

function buildBackendRows(diagnostics: Diagnostics): HealthCheckBackendRow[] {
  const backends = diagnostics.backends;
  if (!backends) return [];
  const rows: HealthCheckBackendRow[] = [];

  const pushRow = (
    backend: BackendKind,
    label: string,
    compatKey: "herdrCore" | "rex" | "tmux",
    entry: {
      enabled: boolean;
      available: boolean;
      reason?: BackendHealthReason;
      configured?: boolean;
      wasAvailable?: boolean;
      version: string | null;
      error: string | null;
    },
    countDetail: string,
  ) => {
    const classification = classifyBackendHealth(backend, entry);
    const cliFallback = diagnostics.cliVersions?.backends?.[compatKey]?.trim() || null;
    const version = entry.version?.trim() || cliFallback;
    const warnings = entry.enabled ? warningsForDependency(diagnostics, compatKey) : [];
    const tone: HealthCheckBackendRow["tone"] =
      classification.tone === "danger"
        ? "danger"
        : warnings.length > 0
          ? "warning"
          : classification.tone;
    const detail = !entry.enabled
      ? null
      : entry.available
        ? countDetail
        : formatUnavailableBackendDetail(entry);
    const needsBackendHint =
      !entry.available &&
      entry.enabled &&
      (classification.tone === "warning" || classification.tone === "danger");
    rows.push({
      backend,
      label,
      experimental: isExperimentalBackend(backend),
      version,
      statusLabel: classification.statusLabel,
      tone,
      detail,
      warnings,
      hint: needsBackendHint ? backendTroubleshootingHint(backend, entry.reason) : null,
      isError: classification.isError,
      isWarning: tone === "warning",
    });
  };

  if (backends.herdrCore) {
    const hc = backends.herdrCore;
    pushRow(
      "herdr-core",
      "herdr-core",
      "herdrCore",
      hc,
      formatBackendCountDetail(hc.terminals, "terminal", hc.remoteTerminals),
    );
  }
  if (backends.rex) {
    const rex = backends.rex;
    pushRow(
      "rex",
      "Rex",
      "rex",
      rex,
      formatBackendCountDetail(rex.sessions, "session", rex.remoteSessions),
    );
  }
  pushRow(
    "tmux",
    "tmux",
    "tmux",
    backends.tmux,
    formatBackendCountDetail(backends.tmux.sessions, "session"),
  );

  return rows;
}

function buildCompanionItem(companion: CompanionStatus): HealthCheckCompanionItem {
  const path = companion.path?.trim() || null;
  switch (companion.state) {
    case "current":
      return {
        state: "current",
        label: "Installed and current",
        tone: "success",
        path,
        action: null,
        actionLabel: null,
        requiresConfirmation: false,
        hint: null,
      };
    case "missing":
      return {
        state: "missing",
        label: "Not installed",
        tone: "warning",
        path,
        action: "install",
        actionLabel: "Install",
        requiresConfirmation: false,
        hint: "Install copies this plugin's companion into Pi's extensions folder. Afterwards, run /reload in Pi agents or restart them.",
      };
    case "outdated":
      return {
        state: "outdated",
        label: "Outdated",
        tone: "warning",
        path,
        action: "install",
        actionLabel: "Update",
        requiresConfirmation: false,
        hint: "Update replaces the companion file with this plugin's version. Afterwards, run /reload in Pi agents or restart them.",
      };
    case "foreign":
      return {
        state: "foreign",
        label: "Another file is in its place",
        tone: "danger",
        path,
        action: "replace",
        actionLabel: "Replace",
        requiresConfirmation: true,
        hint: "Inspect the existing file before replacing it; Replace overwrites it.",
      };
    case "unknown":
      return {
        state: "unknown",
        label: "Couldn't check",
        tone: "warning",
        path,
        action: null,
        actionLabel: null,
        requiresConfirmation: false,
        hint: "See Troubleshooting for help.",
      };
  }
}

function buildSessionHookItem(hook: SessionHookStatus): HealthCheckSessionHookItem | null {
  switch (hook.state) {
    case "current":
      return {
        state: "current",
        label: "Session hook installed",
        tone: "success",
        explanation: null,
        command: null,
        restartNote: null,
        hint: null,
        showCommand: false,
      };
    case "not_installed":
      if (!hook.available) return null;
      return {
        state: "not_installed",
        label: "Optional hook not installed",
        tone: "muted",
        explanation: SESSION_HOOK_EXPLANATION,
        command: SESSION_HOOK_INSTALL_COMMAND,
        restartNote: "Restart the agent after installing. See Troubleshooting → Session hook missing or outdated.",
        hint: SESSION_HOOK_INSTALL_HINT,
        showCommand: true,
      };
    case "outdated":
      return {
        state: "outdated",
        label: "Session hook outdated",
        tone: "warning",
        explanation: SESSION_HOOK_EXPLANATION,
        command: SESSION_HOOK_INSTALL_COMMAND,
        restartNote: "Restart the agent after updating. See Troubleshooting → Session hook missing or outdated.",
        hint: SESSION_HOOK_INSTALL_HINT,
        showCommand: true,
      };
    case "unknown":
      return {
        state: "unknown",
        label: "Couldn't check",
        tone: "warning",
        explanation: null,
        command: null,
        restartNote: null,
        hint: "Couldn't read the session hook or config directory. Check permissions and see Troubleshooting.",
        showCommand: false,
      };
  }
}

function collectAgentIds(diagnostics: Diagnostics): string[] {
  const ids = new Set<string>();
  for (const id of Object.keys(diagnostics.enabledHarnesses ?? {})) ids.add(id);
  for (const id of Object.keys(diagnostics.cliVersions?.agents ?? {})) ids.add(id);
  for (const id of Object.keys(diagnostics.companions ?? {})) ids.add(id);
  if (!diagnostics.companions && diagnostics.companion) ids.add("pi");
  for (const id of Object.keys(diagnostics.sessionHooks ?? {})) ids.add(id);
  for (const warning of diagnostics.compatWarnings ?? []) {
    if (!NON_AGENT_DEPENDENCIES.has(warning.dependency)) ids.add(warning.dependency);
  }

  if (ids.has("generic")) {
    const hasCliVersion = Boolean(
      diagnostics.cliVersions?.agents && Object.hasOwn(diagnostics.cliVersions.agents, "generic"),
    );
    const hasCompanion = Boolean(diagnostics.companions && Object.hasOwn(diagnostics.companions, "generic"));
    const hasSessionHook = Boolean(diagnostics.sessionHooks && Object.hasOwn(diagnostics.sessionHooks, "generic"));
    const hasCompatWarning = warningsForDependency(diagnostics, "generic").length > 0;
    if (!hasCliVersion && !hasCompanion && !hasSessionHook && !hasCompatWarning) {
      ids.delete("generic");
    }
  }

  const knownRank = (id: string): number => {
    const idx = KNOWN_AGENT_ORDER.indexOf(id as (typeof KNOWN_AGENT_ORDER)[number]);
    return idx === -1 ? KNOWN_AGENT_ORDER.length : idx;
  };
  return [...ids].sort((a, b) => knownRank(a) - knownRank(b) || a.localeCompare(b));
}

function buildAgentRows(diagnostics: Diagnostics): HealthCheckAgentRow[] {
  const agentsVersions = diagnostics.cliVersions?.agents;
  return collectAgentIds(diagnostics).map((id): HealthCheckAgentRow => {
    const label = id === "generic" ? "Generic" : (KNOWN_AGENT_LABELS[id] ?? id);
    const experimental = isExperimentalHarness(id);
    const enabled =
      diagnostics.enabledHarnesses && Object.hasOwn(diagnostics.enabledHarnesses, id)
        ? Boolean(diagnostics.enabledHarnesses[id])
        : id === "pi"
          ? diagnostics.piEnabled
          : true;

    if (!enabled) {
      return {
        id,
        label,
        experimental,
        enabled: false,
        statusLabel: "Disabled",
        tone: "muted",
        cliVersionText: null,
        compatWarnings: [],
        companion: null,
        sessionHook: null,
      };
    }

    const hasVersionKey = agentsVersions !== undefined && Object.hasOwn(agentsVersions, id);
    const rawVersion = hasVersionKey ? agentsVersions[id]?.trim() || null : null;
    const cliVersionText = hasVersionKey
      ? (rawVersion ?? "Version not detected")
      : !diagnostics.cliVersions && Object.hasOwn(KNOWN_AGENT_LABELS, id)
        ? "Version not detected"
        : null;

    const compatWarnings = warningsForDependency(diagnostics, id);

    const rawCompanion = diagnostics.companions
      ? diagnostics.companions[id]
      : id === "pi"
        ? diagnostics.companion
        : undefined;
    const companion = rawCompanion ? buildCompanionItem(rawCompanion) : null;

    const rawHook = diagnostics.sessionHooks?.[id];
    const sessionHook = rawHook ? buildSessionHookItem(rawHook) : null;

    const tone: HealthCheckAgentRow["tone"] =
      companion?.tone === "danger"
        ? "danger"
        : compatWarnings.length > 0 || companion?.tone === "warning" || sessionHook?.tone === "warning"
          ? "warning"
          : rawVersion !== null || companion?.tone === "success" || sessionHook?.tone === "success"
            ? "success"
            : "muted";

    const statusLabel =
      tone === "danger"
        ? "Action needed"
        : tone === "warning"
          ? "Needs attention"
          : "Enabled";

    return {
      id,
      label,
      experimental,
      enabled: true,
      statusLabel,
      tone,
      cliVersionText,
      compatWarnings,
      companion,
      sessionHook,
    };
  });
}

function safeNonNegInt(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function buildHookStatusComparisonItem(raw: HookStatusComparison): HealthCheckConfigurationItem {
  const agreements = safeNonNegInt(raw.agreements);
  const noData = safeNonNegInt(raw.noData);
  const transientSkew = safeNonNegInt(raw.transientSkew);
  const postApprovalRunning = safeNonNegInt(raw.knownDivergences?.postApprovalRunning);
  const categories = [
    ["hookBlockedScreenIdle", safeNonNegInt(raw.disagreements?.hookBlockedScreenIdle)],
    ["hookWorkingScreenIdle", safeNonNegInt(raw.disagreements?.hookWorkingScreenIdle)],
    ["hookWorkingScreenBlocked", safeNonNegInt(raw.disagreements?.hookWorkingScreenBlocked)],
    ["hookIdleScreenWorking", safeNonNegInt(raw.disagreements?.hookIdleScreenWorking)],
    ["hookIdleScreenBlocked", safeNonNegInt(raw.disagreements?.hookIdleScreenBlocked)],
    ["other", safeNonNegInt(raw.disagreements?.other)],
  ] as const;
  const categorySum = categories.reduce((sum, [, count]) => sum + count, 0);
  const totalDisagreements = Math.max(safeNonNegInt(raw.disagreements?.total), categorySum);
  const comparedSamples = agreements + totalDisagreements;
  const agreementRateBps =
    comparedSamples > 0
      ? Number((BigInt(agreements) * 10_000n) / BigInt(comparedSamples))
      : undefined;

  let statusLabel: string;
  let tone: HealthCheckConfigurationItem["tone"];
  if (comparedSamples === 0 || agreementRateBps === undefined) {
    statusLabel = "No compared samples";
    tone = "muted";
  } else {
    const tenths = Math.floor(agreementRateBps / 10);
    const whole = Math.floor(tenths / 10);
    const tenth = tenths % 10;
    statusLabel = tenth === 0 ? `${whole}% match` : `${whole}.${tenth}% match`;
    tone = agreementRateBps >= 9500 ? "success" : "warning";
  }

  const nonZeroDisagreements = categories
    .filter(([, count]) => count > 0)
    .map(([key, count]) => `${key}=${count}`);
  const detailParts = [
    comparedSamples > 0
      ? `${comparedSamples} compared (${agreements} agreed, ${totalDisagreements} disagreed)`
      : "0 compared",
    `noData ${noData}`,
    `transientSkew ${transientSkew}`,
    `postApprovalRunning ${postApprovalRunning}`,
  ];
  if (nonZeroDisagreements.length > 0) {
    detailParts.push(`disagreements: ${nonZeroDisagreements.join(", ")}`);
  }

  return {
    id: "hook-status-comparison",
    label: "Hook status comparison",
    statusLabel,
    tone,
    detail: detailParts.join(" · "),
    action: null,
  };
}

const HOOK_STATUS_RESOLUTION_BACKENDS = ["tmux", "herdrCore", "rex"] as const;

function buildHookStatusResolutionItem(raw: HookStatusResolution): HealthCheckConfigurationItem {
  const hookHit = safeNonNegInt(raw.hookHit);
  const reasons = HOOK_STATUS_FALLBACK_REASONS.map(
    (reason) => [reason, safeNonNegInt(raw.fallbackReasons?.[reason])] as const,
  );
  const fallback = reasons.reduce((sum, [, count]) => sum + count, 0);
  const total = hookHit + fallback;
  const hitRateBps = total > 0 ? Number((BigInt(hookHit) * 10_000n) / BigInt(total)) : undefined;

  let statusLabel: string;
  let tone: HealthCheckConfigurationItem["tone"];
  if (total === 0 || hitRateBps === undefined) {
    statusLabel = "No samples";
    tone = "muted";
  } else {
    const tenths = Math.floor(hitRateBps / 10);
    const whole = Math.floor(tenths / 10);
    const tenth = tenths % 10;
    const pctText = tenth === 0 ? `${whole}%` : `${whole}.${tenth}%`;
    statusLabel = `${pctText} hit (${hookHit}/${total})`;
    tone = hitRateBps >= 9500 ? "success" : "warning";
  }

  const hitWord = hookHit === 1 ? "hit" : "hits";
  const fallbackWord = fallback === 1 ? "fallback" : "fallbacks";
  const detailParts = [`${hookHit} ${hitWord}, ${fallback} ${fallbackWord}`];

  const nonZeroReasons = reasons
    .filter(([, count]) => count > 0)
    .map(([reason, count]) => `${reason}=${count}`);
  if (nonZeroReasons.length > 0) {
    detailParts.push(`fallbacks: ${nonZeroReasons.join(", ")}`);
  }

  if (raw.byBackend && typeof raw.byBackend === "object") {
    const backendParts: string[] = [];
    for (const backend of HOOK_STATUS_RESOLUTION_BACKENDS) {
      const counts = raw.byBackend[backend];
      if (!counts || typeof counts !== "object") continue;
      const bh = safeNonNegInt(counts.hookHit);
      const bf = safeNonNegInt(counts.fallback);
      const bt = bh + bf;
      if (bt > 0) {
        backendParts.push(`${backend}=${bh}/${bt}`);
      }
    }
    if (backendParts.length > 0) {
      detailParts.push(`backends: ${backendParts.join(", ")}`);
    }
  }

  return {
    id: "hook-status-resolution",
    label: "Hook-first status",
    statusLabel,
    tone,
    detail: detailParts.join(" · "),
    action: null,
  };
}

/**
 * Pure structured data model for the on-demand Settings Health Check UI.
 * Never computes overall scores or unsupported capability tiers, and never turns a null CLI version into "not installed".
 */
export function buildHealthCheckReport(diagnostics: Diagnostics): HealthCheckReport {
  const pluginVersion = diagnostics.pluginVersion?.trim() || null;
  const paseoVersion = diagnostics.cliVersions?.paseo?.trim() || null;
  const paseoWarnings = warningsForDependency(diagnostics, "paseo");
  const nodeVersion = diagnostics.nodeVersion?.trim() || null;

  const environment: HealthCheckEnvironmentRow[] = [
    {
      id: "plugin",
      label: "Mux plugin",
      version: pluginVersion,
      statusLabel: pluginVersion ?? "Version not detected",
      tone: pluginVersion ? "success" : "muted",
      warnings: [],
    },
    {
      id: "paseo",
      label: "Paseo",
      version: paseoVersion,
      statusLabel: paseoVersion ?? "Version not detected",
      tone: paseoWarnings.length > 0 ? "warning" : paseoVersion ? "success" : "muted",
      warnings: paseoWarnings,
    },
    {
      id: "node",
      label: "Node",
      version: nodeVersion,
      statusLabel: nodeVersion ?? "Version not detected",
      tone: nodeVersion ? "success" : "muted",
      warnings: [],
    },
  ];

  // Tolerate legacy test payloads that passed `backend.status === "connected"` without `backend.connected`.
  const backendConnected =
    typeof diagnostics.backend?.connected === "boolean"
      ? diagnostics.backend.connected
      : (diagnostics.backend as { status?: string } | undefined)?.status === "connected";

  const backends: HealthCheckBackendsGroup = {
    allUnreachable: !backendConnected,
    unreachableError: !backendConnected ? (diagnostics.backend?.error?.trim() || "No backend reachable") : null,
    modeLabel: diagnostics.backends ? backendModeLabel(diagnostics.backends.mode) : null,
    rows: buildBackendRows(diagnostics),
  };

  const agents = buildAgentRows(diagnostics);

  const guard = diagnostics.paseoUsageGuard;
  const configuration: HealthCheckConfigurationItem[] = [
    guard === undefined
      ? {
          id: "paseo-usage-polling",
          label: "Paseo usage polling",
          statusLabel: "Not checked",
          tone: "muted",
          detail: null,
          action: null,
        }
      : guard.safe
        ? {
            id: "paseo-usage-polling",
            label: "Paseo usage polling",
            statusLabel: "Safe",
            tone: "success",
            detail: `Usage polling is disabled in ${guard.configPath}.`,
            action: null,
          }
        : {
            id: "paseo-usage-polling",
            label: "Paseo usage polling",
            statusLabel: "Warning",
            tone: "warning",
            detail: guard.warning?.trim() || usageGuardBanner(guard),
            action: "disable",
          },
  ];
  if (diagnostics.hookStatusComparison) {
    configuration.push(buildHookStatusComparisonItem(diagnostics.hookStatusComparison));
  }
  if (diagnostics.hookStatusResolution) {
    configuration.push(buildHookStatusResolutionItem(diagnostics.hookStatusResolution));
  }

  return { environment, backends, agents, configuration };
}
