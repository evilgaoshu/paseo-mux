import { describe, expect, it } from "vitest";
import { diagnosticsSchema, type Diagnostics } from "../shared/rpc.js";
import { backendModeLabel, classifyBackendHealth, formatUnavailableBackendDetail } from "../client/backend-health.js";
import { buildHealthCheckReport, SESSION_HOOK_INSTALL_HINT } from "../client/health-check.js";

function baseDiagnostics(overrides: Partial<Diagnostics> = {}): Diagnostics {
  return diagnosticsSchema.parse({
    pluginVersion: "0.6.4",
    nodeVersion: "v22.14.0",
    piEnabled: true,
    enabledHarnesses: { claude: true, codex: true, agy: true, pi: true, generic: true },
    backend: { connected: true, version: "tmux 3.4", error: null },
    companion: { state: "current", path: "~/.pi/agent/extensions/paseo-mux-pi-input.ts" },
    companions: { pi: { state: "current", path: "~/.pi/agent/extensions/paseo-mux-pi-input.ts" } },
    sessionHooks: {
      claude: { state: "current", available: true },
      codex: { state: "not_installed", available: true },
    },
    paseoUsageGuard: {
      configPath: "~/.paseo/config.json",
      usageEnabled: false,
      safe: true,
      warning: null,
    },
    backends: {
      mode: "auto",
      herdrCore: {
        enabled: true,
        available: false,
        reason: "not_running",
        configured: false,
        wasAvailable: false,
        version: null,
        terminals: 0,
        error: "socket not found",
      },
      rex: {
        enabled: true,
        available: false,
        reason: "not_installed",
        configured: false,
        wasAvailable: false,
        version: null,
        sessions: 0,
        error: "rex not found",
      },
      tmux: {
        enabled: true,
        available: true,
        reason: "ready",
        configured: false,
        wasAvailable: true,
        version: "3.4",
        sessions: 2,
        error: null,
      },
    },
    cliVersions: {
      paseo: "0.21.0",
      backends: { herdrCore: "0.3.1", rex: null, tmux: "tmux 3.4" },
      agents: { claude: "2.1.0", codex: null, agy: "1.4.2", pi: "0.55.0" },
    },
    compatWarnings: [],
    agents: [],
    counts: { agents: 0, inputReady: 0, degraded: 0, readOnly: 0, unknown: 0 },
    ...overrides,
  });
}

describe("classifyBackendHealth", () => {
  it("classifies disabled and available backends accurately across herdr-core, rex, and tmux", () => {
    expect(classifyBackendHealth("herdr-core", { enabled: false, available: false })).toEqual({
      statusLabel: "Disabled",
      tone: "muted",
      countsAsDown: false,
      isError: false,
      isWarning: false,
      isLegacyUnavailable: false,
    });
    expect(classifyBackendHealth("herdr-core", { enabled: true, available: true, reason: "ready" })).toEqual({
      statusLabel: "Connected",
      tone: "success",
      countsAsDown: false,
      isError: false,
      isWarning: false,
      isLegacyUnavailable: false,
    });
    expect(classifyBackendHealth("rex", { enabled: true, available: true, reason: "ready" })).toEqual({
      statusLabel: "Connected",
      tone: "success",
      countsAsDown: false,
      isError: false,
      isWarning: false,
      isLegacyUnavailable: false,
    });
    expect(classifyBackendHealth("tmux", { enabled: true, available: true, reason: "ready" })).toEqual({
      statusLabel: "Available",
      tone: "success",
      countsAsDown: false,
      isError: false,
      isWarning: false,
      isLegacyUnavailable: false,
    });
  });

  it("covers every row of the unavailable user-intent matrix", () => {
    // Auto unconfigured not_installed -> muted, not down
    expect(
      classifyBackendHealth("rex", {
        enabled: true,
        available: false,
        reason: "not_installed",
        configured: false,
        wasAvailable: false,
      }),
    ).toEqual({
      statusLabel: "Not installed",
      tone: "muted",
      countsAsDown: false,
      isError: false,
      isWarning: false,
      isLegacyUnavailable: false,
    });

    // Auto unconfigured not_running -> muted, not down
    expect(
      classifyBackendHealth("herdr-core", {
        enabled: true,
        available: false,
        reason: "not_running",
        configured: false,
        wasAvailable: false,
      }),
    ).toEqual({
      statusLabel: "Not running",
      tone: "muted",
      countsAsDown: false,
      isError: false,
      isWarning: false,
      isLegacyUnavailable: false,
    });

    // Explicitly configured not_installed -> warning, counts as down
    expect(
      classifyBackendHealth("rex", {
        enabled: true,
        available: false,
        reason: "not_installed",
        configured: true,
        wasAvailable: false,
      }),
    ).toEqual({
      statusLabel: "Not installed",
      tone: "warning",
      countsAsDown: true,
      isError: false,
      isWarning: true,
      isLegacyUnavailable: false,
    });

    // Explicitly configured not_running -> warning, counts as down
    expect(
      classifyBackendHealth("herdr-core", {
        enabled: true,
        available: false,
        reason: "not_running",
        configured: true,
        wasAvailable: false,
      }),
    ).toEqual({
      statusLabel: "Not running",
      tone: "warning",
      countsAsDown: true,
      isError: false,
      isWarning: true,
      isLegacyUnavailable: false,
    });

    // Unconfigured but wasAvailable earlier -> warning, counts as down
    expect(
      classifyBackendHealth("herdr-core", {
        enabled: true,
        available: false,
        reason: "not_running",
        configured: false,
        wasAvailable: true,
      }),
    ).toEqual({
      statusLabel: "Not running",
      tone: "warning",
      countsAsDown: true,
      isError: false,
      isWarning: true,
      isLegacyUnavailable: false,
    });

    expect(
      classifyBackendHealth("rex", {
        enabled: true,
        available: false,
        reason: "not_installed",
        configured: false,
        wasAvailable: true,
      }),
    ).toEqual({
      statusLabel: "Not installed",
      tone: "warning",
      countsAsDown: true,
      isError: false,
      isWarning: true,
      isLegacyUnavailable: false,
    });

    // Failed probe -> always warning & counts as down even when unconfigured
    expect(
      classifyBackendHealth("tmux", {
        enabled: true,
        available: false,
        reason: "failed",
        configured: false,
        wasAvailable: false,
      }),
    ).toEqual({
      statusLabel: "Failed",
      tone: "warning",
      countsAsDown: true,
      isError: false,
      isWarning: true,
      isLegacyUnavailable: false,
    });

    // Defensive fallback if reason is "ready" while available is false
    expect(
      classifyBackendHealth("herdr-core", {
        enabled: true,
        available: false,
        reason: "ready",
        configured: false,
        wasAvailable: false,
      }),
    ).toEqual({
      statusLabel: "Failed",
      tone: "warning",
      countsAsDown: true,
      isError: false,
      isWarning: true,
      isLegacyUnavailable: false,
    });

    // Legacy daemon without reason -> exact legacy danger / Unavailable behavior
    expect(
      classifyBackendHealth("rex", {
        enabled: true,
        available: false,
      }),
    ).toEqual({
      statusLabel: "Unavailable",
      tone: "danger",
      countsAsDown: true,
      isError: true,
      isWarning: false,
      isLegacyUnavailable: true,
    });
  });

  it("formats unavailable details and mode labels cleanly", () => {
    expect(formatUnavailableBackendDetail({ error: "socket closed", wasAvailable: false })).toBe("socket closed");
    expect(formatUnavailableBackendDetail({ error: "socket closed", wasAvailable: true })).toBe(
      "Was connected earlier · socket closed",
    );
    expect(formatUnavailableBackendDetail({ error: null, wasAvailable: true })).toBe("Was connected earlier");
    expect(backendModeLabel("auto")).toBe("Auto (herdr-core + Rex (Experimental) + tmux)");
  });
});

describe("buildHealthCheckReport", () => {
  it("builds environment, backends, agents, and configuration without overall scores or capability tiers", () => {
    const report = buildHealthCheckReport(baseDiagnostics());

    expect(report.environment).toEqual([
      { id: "plugin", label: "Mux plugin", version: "0.6.4", statusLabel: "0.6.4", tone: "success", warnings: [] },
      { id: "paseo", label: "Paseo CLI (on PATH)", version: "0.21.0", statusLabel: "0.21.0", tone: "success", warnings: [] },
      { id: "node", label: "Node", version: "v22.14.0", statusLabel: "v22.14.0", tone: "success", warnings: [] },
    ]);

    expect(report.backends.allUnreachable).toBe(false);
    expect(report.backends.unreachableError).toBeNull();
    expect(report.backends.modeLabel).toBe("Auto (herdr-core + Rex (Experimental) + tmux)");
    expect(report.backends.rows).toEqual([
      {
        backend: "herdr-core",
        label: "herdr-core",
        experimental: false,
        version: "0.3.1",
        statusLabel: "Not running",
        tone: "muted",
        detail: "socket not found",
        warnings: [],
        hint: null,
        isError: false,
        isWarning: false,
      },
      {
        backend: "rex",
        label: "Rex",
        experimental: true,
        version: null,
        statusLabel: "Not installed",
        tone: "muted",
        detail: "rex not found",
        warnings: [],
        hint: null,
        isError: false,
        isWarning: false,
      },
      {
        backend: "tmux",
        label: "tmux",
        experimental: false,
        version: "3.4",
        statusLabel: "Available",
        tone: "success",
        detail: "2 sessions",
        warnings: [],
        hint: null,
        isError: false,
        isWarning: false,
      },
    ]);

    // "generic" omitted when it has no cliVersion, companion, sessionHook, or compatWarning.
    expect(report.agents.map((a) => a.id)).toEqual(["claude", "codex", "agy", "pi"]);

    // Null CLI version says "Version not detected", NEVER "not installed".
    const codex = report.agents.find((a) => a.id === "codex")!;
    expect(codex.cliVersionText).toBe("Version not detected");
    expect(codex.cliVersionText?.toLowerCase()).not.toContain("not installed");

    // Configuration group shows Safe for disabled usage polling.
    expect(report.configuration).toEqual([
      {
        id: "paseo-usage-polling",
        label: "Paseo usage polling",
        statusLabel: "Safe",
        tone: "success",
        detail: "Usage polling is disabled in ~/.paseo/config.json.",
        action: null,
      },
    ]);

    // Ensure no overall score or capability tier copy exists anywhere in the report.
    const serialized = JSON.stringify(report);
    expect(serialized).not.toMatch(/\b\d+\s*\/\s*\d+\b|Full support|Basic control/i);
  });

  it("handles missing Paseo/Node versions as Version not detected and surfaces Paseo compat warnings", () => {
    const report = buildHealthCheckReport(
      baseDiagnostics({
        nodeVersion: null,
        cliVersions: {
          paseo: null,
          backends: { herdrCore: null, rex: null, tmux: null },
          agents: { claude: null },
        },
        compatWarnings: [
          {
            dependency: "paseo",
            baseline: "0.21.0",
            detected: "0.19.0",
            reason: "older",
            message: "Paseo 0.19.0 is older than verified baseline 0.21.0.",
          },
        ],
      }),
    );

    expect(report.environment[1]).toEqual({
      id: "paseo",
      label: "Paseo CLI (on PATH)",
      version: null,
      statusLabel: "Version not detected",
      tone: "warning",
      warnings: ["Paseo 0.19.0 is older than verified baseline 0.21.0."],
    });
    expect(report.environment[2]).toEqual({
      id: "node",
      label: "Node",
      version: null,
      statusLabel: "Version not detected",
      tone: "muted",
      warnings: [],
    });
  });

  it("maps all 4 session hook states accurately and suppresses hooks when available is false or agent is disabled", () => {
    const report = buildHealthCheckReport(
      baseDiagnostics({
        enabledHarnesses: { claude: true, codex: true, agy: true, pi: false },
        sessionHooks: {
          claude: { state: "current", available: true },
          codex: { state: "not_installed", available: true },
          agy: { state: "outdated", available: true },
          pi: { state: "not_installed", available: true },
        },
      }),
    );

    const claude = report.agents.find((a) => a.id === "claude")!;
    expect(claude.sessionHook).toEqual({
      state: "current",
      label: "Session hook installed",
      tone: "success",
      explanation: null,
      restartNote: null,
      hint: null,
    });

    expect(SESSION_HOOK_INSTALL_HINT).toContain("Mux → Hooks");
    expect(SESSION_HOOK_INSTALL_HINT).toContain("Settings → Plugins → Mux → Session hooks");
    expect(SESSION_HOOK_INSTALL_HINT).not.toContain("plugin/scripts/");

    const codex = report.agents.find((a) => a.id === "codex")!;
    expect(codex.sessionHook).toEqual({
      state: "not_installed",
      label: "Optional hook not installed",
      tone: "muted",
      explanation: expect.stringContaining("multiple agents share one folder"),
      restartNote: "Restart the agent after installing. See Troubleshooting → Session hook missing or outdated.",
      hint: SESSION_HOOK_INSTALL_HINT,
    });

    const agy = report.agents.find((a) => a.id === "agy")!;
    expect(agy.sessionHook).toEqual({
      state: "outdated",
      label: "Session hook outdated",
      tone: "warning",
      explanation: expect.stringContaining("multiple agents share one folder"),
      restartNote: "Restart the agent after updating. See Troubleshooting → Session hook missing or outdated.",
      hint: SESSION_HOOK_INSTALL_HINT,
    });
    expect(agy.tone).toBe("warning");

    // Disabled agent suppresses cli version, companion action, and session hook prompt.
    const pi = report.agents.find((a) => a.id === "pi")!;
    expect(pi).toEqual({
      id: "pi",
      label: "Pi",
      experimental: false,
      enabled: false,
      statusLabel: "Disabled",
      tone: "muted",
      cliVersionText: null,
      compatWarnings: [],
      companion: null,
      sessionHook: null,
    });

    // not_installed with available: false suppresses the prompt; unknown shows Couldn't check (never "not installed").
    const report2 = buildHealthCheckReport(
      baseDiagnostics({
        sessionHooks: {
          claude: { state: "not_installed", available: false },
          codex: { state: "unknown", available: false },
        },
      }),
    );
    expect(report2.agents.find((a) => a.id === "claude")!.sessionHook).toBeNull();
    const unknownHook = report2.agents.find((a) => a.id === "codex")!.sessionHook!;
    expect(unknownHook).toEqual({
      state: "unknown",
      label: "Couldn't check",
      tone: "warning",
      explanation: null,
      restartNote: null,
      hint: "Couldn't read the session hook or config directory. Check permissions and see Troubleshooting.",
    });
    expect(unknownHook.label.toLowerCase()).not.toContain("not installed");
  });

  it("maps every companion state accurately (current, missing, outdated, foreign, unknown)", () => {
    const cases = [
      { state: "current" as const, label: "Installed and current", tone: "success", action: null, actionLabel: null, requiresConfirmation: false },
      { state: "missing" as const, label: "Not installed", tone: "warning", action: "install", actionLabel: "Install", requiresConfirmation: false },
      { state: "outdated" as const, label: "Outdated", tone: "warning", action: "install", actionLabel: "Update", requiresConfirmation: false },
      { state: "foreign" as const, label: "Another file is in its place", tone: "danger", action: "replace", actionLabel: "Replace", requiresConfirmation: true },
      { state: "unknown" as const, label: "Couldn't check", tone: "warning", action: null, actionLabel: null, requiresConfirmation: false },
    ];

    for (const expected of cases) {
      const report = buildHealthCheckReport(
        baseDiagnostics({
          companions: { pi: { state: expected.state, path: "~/.pi/agent/extensions/paseo-mux-pi-input.ts" } },
        }),
      );
      const pi = report.agents.find((a) => a.id === "pi")!;
      expect(pi.companion, expected.state).toMatchObject({
        state: expected.state,
        label: expected.label,
        tone: expected.tone,
        action: expected.action,
        actionLabel: expected.actionLabel,
        requiresConfirmation: expected.requiresConfirmation,
      });
    }
  });

  it("handles compat warnings on backends and agents, unsafe/absent usage guard, and all-unreachable backends", () => {
    const report = buildHealthCheckReport(
      baseDiagnostics({
        backend: { connected: false, version: null, error: "all backends failed" },
        backends: {
          mode: "auto",
          herdrCore: {
            enabled: true,
            available: false,
            reason: "not_running",
            configured: false,
            wasAvailable: true,
            version: null,
            terminals: 0,
            error: "ENOENT",
          },
          rex: {
            enabled: true,
            available: false,
            reason: "failed",
            configured: false,
            wasAvailable: false,
            version: null,
            sessions: 0,
            error: "timeout",
          },
          tmux: {
            enabled: true,
            available: true,
            reason: "ready",
            configured: false,
            wasAvailable: true,
            version: "3.1",
            sessions: 0,
            error: null,
          },
        },
        compatWarnings: [
          {
            dependency: "tmux",
            baseline: "3.3a",
            detected: "3.1",
            reason: "older",
            message: "tmux 3.1 is older than verified baseline 3.3a.",
          },
          {
            dependency: "claude",
            baseline: "2.0.0",
            detected: "1.9.0",
            reason: "older",
            message: "Claude Code 1.9.0 is older than baseline 2.0.0.",
          },
        ],
        paseoUsageGuard: {
          configPath: "~/.paseo/config.json",
          usageEnabled: "default",
          safe: false,
          warning: "Usage polling is active.",
        },
      }),
    );

    expect(report.backends.allUnreachable).toBe(true);
    expect(report.backends.unreachableError).toBe("all backends failed");

    const hc = report.backends.rows.find((r) => r.backend === "herdr-core")!;
    expect(hc.tone).toBe("warning");
    expect(hc.detail).toBe("Was connected earlier · ENOENT");
    expect(hc.hint).toContain("Start herdr-core manually");

    const rex = report.backends.rows.find((r) => r.backend === "rex")!;
    expect(rex.tone).toBe("warning");
    expect(rex.statusLabel).toBe("Failed");
    expect(rex.hint).toContain("Troubleshooting");

    const tmux = report.backends.rows.find((r) => r.backend === "tmux")!;
    expect(tmux.tone).toBe("warning");
    expect(tmux.warnings).toEqual(["tmux 3.1 is older than verified baseline 3.3a."]);

    const claude = report.agents.find((a) => a.id === "claude")!;
    expect(claude.tone).toBe("warning");
    expect(claude.compatWarnings).toEqual(["Claude Code 1.9.0 is older than baseline 2.0.0."]);

    expect(report.configuration).toEqual([
      {
        id: "paseo-usage-polling",
        label: "Paseo usage polling",
        statusLabel: "Warning",
        tone: "warning",
        detail: "Usage polling is active.",
        action: "disable",
      },
    ]);

    const withoutGuard = buildHealthCheckReport(baseDiagnostics({ paseoUsageGuard: undefined }));
    expect(withoutGuard.configuration).toEqual([
      {
        id: "paseo-usage-polling",
        label: "Paseo usage polling",
        statusLabel: "Not checked",
        tone: "muted",
        detail: null,
        action: null,
      },
    ]);
  });

  it("appends hook-status-comparison configuration row with floored match rate and integer breakdown when present, and omits it when absent", () => {
    const absent = buildHealthCheckReport(baseDiagnostics());
    expect(absent.configuration.map((item) => item.id)).toEqual(["paseo-usage-polling"]);

    // 197/200 -> 98.5% match, success tone, non-zero disagreement breakdown only
    const highMatch = buildHealthCheckReport(
      baseDiagnostics({
        hookStatusComparison: {
          totalObservations: 215,
          comparedSamples: 200,
          agreementRateBps: 9850,
          agreementRatePct: 98,
          agreements: 197,
          noData: 10,
          transientSkew: 2,
          knownDivergences: { postApprovalRunning: 3 },
          disagreements: {
            total: 3,
            hookBlockedScreenIdle: 1,
            hookWorkingScreenIdle: 2,
            hookWorkingScreenBlocked: 0,
            hookIdleScreenWorking: 0,
            hookIdleScreenBlocked: 0,
            other: 0,
          },
        },
      }),
    );
    expect(highMatch.configuration).toHaveLength(2);
    expect(highMatch.configuration[1]).toEqual({
      id: "hook-status-comparison",
      label: "Hook status comparison",
      statusLabel: "98.5% match",
      tone: "success",
      detail:
        "200 compared (197 agreed, 3 disagreed) · noData 10 · transientSkew 2 · postApprovalRunning 3 · disagreements: hookBlockedScreenIdle=1, hookWorkingScreenIdle=2",
      action: null,
    });

    // 999/1000 floors to 99.9% match (never rounds up to 100% match); works even if older daemon omits optional derived fields
    const nearPerfect = buildHealthCheckReport(
      baseDiagnostics({
        hookStatusComparison: {
          agreements: 999,
          noData: 0,
          transientSkew: 0,
          knownDivergences: { postApprovalRunning: 0 },
          disagreements: {
            total: 1,
            hookBlockedScreenIdle: 0,
            hookWorkingScreenIdle: 0,
            hookWorkingScreenBlocked: 0,
            hookIdleScreenWorking: 0,
            hookIdleScreenBlocked: 0,
            other: 1,
          },
        },
      }),
    );
    expect(nearPerfect.configuration[1]?.statusLabel).toBe("99.9% match");
    expect(nearPerfect.configuration[1]?.tone).toBe("success");

    // 1000/1000 -> 100% match
    const perfect = buildHealthCheckReport(
      baseDiagnostics({
        hookStatusComparison: {
          agreements: 1000,
          noData: 0,
          transientSkew: 0,
          knownDivergences: { postApprovalRunning: 0 },
          disagreements: {
            total: 0,
            hookBlockedScreenIdle: 0,
            hookWorkingScreenIdle: 0,
            hookWorkingScreenBlocked: 0,
            hookIdleScreenWorking: 0,
            hookIdleScreenBlocked: 0,
            other: 0,
          },
        },
      }),
    );
    expect(perfect.configuration[1]?.statusLabel).toBe("100% match");
    expect(perfect.configuration[1]?.tone).toBe("success");
    expect(perfect.configuration[1]?.detail).not.toContain("disagreements:");

    // Low match (2/4 -> 50% match) -> warning tone
    const lowMatch = buildHealthCheckReport(
      baseDiagnostics({
        hookStatusComparison: {
          agreements: 2,
          noData: 1,
          transientSkew: 1,
          knownDivergences: { postApprovalRunning: 1 },
          disagreements: {
            total: 2,
            hookBlockedScreenIdle: 0,
            hookWorkingScreenIdle: 1,
            hookWorkingScreenBlocked: 0,
            hookIdleScreenWorking: 0,
            hookIdleScreenBlocked: 1,
            other: 0,
          },
        },
      }),
    );
    expect(lowMatch.configuration[1]?.statusLabel).toBe("50% match");
    expect(lowMatch.configuration[1]?.tone).toBe("warning");
    expect(lowMatch.configuration[1]?.detail).toContain("hookWorkingScreenIdle=1, hookIdleScreenBlocked=1");

    // Zero compared samples -> "No compared samples" with muted tone
    const noCompared = buildHealthCheckReport(
      baseDiagnostics({
        hookStatusComparison: {
          totalObservations: 5,
          comparedSamples: 0,
          agreements: 0,
          noData: 5,
          transientSkew: 0,
          knownDivergences: { postApprovalRunning: 0 },
          disagreements: {
            total: 0,
            hookBlockedScreenIdle: 0,
            hookWorkingScreenIdle: 0,
            hookWorkingScreenBlocked: 0,
            hookIdleScreenWorking: 0,
            hookIdleScreenBlocked: 0,
            other: 0,
          },
        },
      }),
    );
    expect(noCompared.configuration[1]).toEqual({
      id: "hook-status-comparison",
      label: "Hook status comparison",
      statusLabel: "No compared samples",
      tone: "muted",
      detail: "0 compared · noData 5 · transientSkew 0 · postApprovalRunning 0",
      action: null,
    });
  });

  it("appends hook-status-resolution configuration row when present with tone threshold (>=95% success, <95% warning), non-zero fallback reasons, and per-backend counts, and omits it when absent", () => {
    const zeroReasons = () => ({
      noEvents: 0,
      expired: 0,
      sessionMismatch: 0,
      ancestorsMismatch: 0,
      processStartMismatch: 0,
      idOrAgentMismatch: 0,
      parseOrReadError: 0,
      timeout: 0,
      missingSessionId: 0,
      foregroundUnknown: 0,
      stalePane: 0,
      remotePane: 0,
      fallbackBlockedGuard: 0,
      staleWorkingFallbackIdle: 0,
      staleBlockedFallbackIdle: 0,
      derivedUnknown: 0,
    });

    // Absent -> omitted cleanly
    const absent = buildHealthCheckReport(baseDiagnostics());
    expect(absent.configuration.map((item) => item.id)).toEqual(["paseo-usage-polling"]);

    // Exact 95% boundary (19/20) -> success tone, non-zero reasons and per-backend counts
    const boundary95 = buildHealthCheckReport(
      baseDiagnostics({
        hookStatusResolution: {
          total: 20,
          hookHit: 19,
          fallback: 1,
          fallbackReasons: { ...zeroReasons(), noEvents: 1 },
          byBackend: {
            tmux: { hookHit: 10, fallback: 0 },
            herdrCore: { hookHit: 9, fallback: 1 },
            rex: { hookHit: 0, fallback: 0 },
          },
        },
      }),
    );
    expect(boundary95.configuration).toHaveLength(2);
    expect(boundary95.configuration[1]).toEqual({
      id: "hook-status-resolution",
      label: "Hook-first status",
      statusLabel: "95% hit (19/20)",
      tone: "success",
      detail: "19 hits, 1 fallback · fallbacks: noEvents=1 · backends: tmux=10/10, herdrCore=9/10",
      action: null,
    });

    // 999/1000 floors to 99.9% hit (never rounds up to 100%) -> success tone
    const nearPerfect = buildHealthCheckReport(
      baseDiagnostics({
        hookStatusResolution: {
          total: 1000,
          hookHit: 999,
          fallback: 1,
          fallbackReasons: { ...zeroReasons(), timeout: 1 },
        },
      }),
    );
    expect(nearPerfect.configuration[1]).toEqual({
      id: "hook-status-resolution",
      label: "Hook-first status",
      statusLabel: "99.9% hit (999/1000)",
      tone: "success",
      detail: "999 hits, 1 fallback · fallbacks: timeout=1",
      action: null,
    });

    // 100% hit (10/10) -> success tone, omits "fallbacks:" segment
    const perfect = buildHealthCheckReport(
      baseDiagnostics({
        hookStatusResolution: {
          total: 10,
          hookHit: 10,
          fallback: 0,
          fallbackReasons: zeroReasons(),
          byBackend: {
            tmux: { hookHit: 6, fallback: 0 },
            rex: { hookHit: 4, fallback: 0 },
          },
        },
      }),
    );
    expect(perfect.configuration[1]).toEqual({
      id: "hook-status-resolution",
      label: "Hook-first status",
      statusLabel: "100% hit (10/10)",
      tone: "success",
      detail: "10 hits, 0 fallbacks · backends: tmux=6/6, rex=4/4",
      action: null,
    });
    expect(perfect.configuration[1]?.detail).not.toContain("fallbacks:");

    // Just below 95% (949/1000 -> 94.9%) -> warning tone
    const below95 = buildHealthCheckReport(
      baseDiagnostics({
        hookStatusResolution: {
          total: 1000,
          hookHit: 949,
          fallback: 51,
          fallbackReasons: { ...zeroReasons(), expired: 30, remotePane: 21 },
          byBackend: {
            tmux: { hookHit: 900, fallback: 30 },
            herdrCore: { hookHit: 49, fallback: 21 },
          },
        },
      }),
    );
    expect(below95.configuration[1]).toEqual({
      id: "hook-status-resolution",
      label: "Hook-first status",
      statusLabel: "94.9% hit (949/1000)",
      tone: "warning",
      detail: "949 hits, 51 fallbacks · fallbacks: expired=30, remotePane=21 · backends: tmux=900/930, herdrCore=49/70",
      action: null,
    });

    // Singular grammar (1 hit, 1 fallback -> 50% hit (1/2), warning tone)
    const singular = buildHealthCheckReport(
      baseDiagnostics({
        hookStatusResolution: {
          total: 2,
          hookHit: 1,
          fallback: 1,
          fallbackReasons: { ...zeroReasons(), fallbackBlockedGuard: 1 },
        },
      }),
    );
    expect(singular.configuration[1]).toEqual({
      id: "hook-status-resolution",
      label: "Hook-first status",
      statusLabel: "50% hit (1/2)",
      tone: "warning",
      detail: "1 hit, 1 fallback · fallbacks: fallbackBlockedGuard=1",
      action: null,
    });
  });
});
