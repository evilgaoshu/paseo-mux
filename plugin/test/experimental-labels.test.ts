import { describe, expect, it } from "vitest";
import {
  EXPERIMENTAL_SUFFIX,
  EXPERIMENTAL_TAG,
  baseBackendName,
  formatBackendChoiceLabel,
  isExperimentalBackend,
  isExperimentalHarness,
  withExperimentalLabel,
} from "../shared/experimental.js";
import { BACKEND_MODES, LAUNCH_BACKENDS } from "../shared/settings.js";
import { backendKindSchema, type Diagnostics } from "../shared/rpc.js";
import { harnesses } from "../server/harness/registry.js";
import { createMuxProvider } from "../server/provider.js";
import { backendModeLabel } from "../client/backend-health.js";
import { buildHealthCheckReport } from "../client/health-check.js";
import { agentSpeech, harnessBadgeSpec } from "../client/helpers.js";
import { backendLabel, describeBackends } from "../client/helpers-backend.js";
import { classifyCache } from "../client/time.js";
import { BACKEND_FILTERS, OVERVIEW_GROUP_OPTIONS, type FlatAgent } from "../client/view.js";
import { backendSummary } from "../client/view-summary.js";

function sampleFlatAgent(overrides: Partial<FlatAgent["agent"]> = {}): FlatAgent {
  return {
    agent: {
      terminalId: "tmux:%1",
      paneId: "tmux:%1",
      backend: "tmux",
      name: "worker",
      title: "Fix build",
      kind: "opencode",
      harness: "Generic",
      provider: "mux-generic",
      status: "idle",
      cwd: "/repo",
      paseoAgentId: null,
      duplicateChatIds: [],
      attachCommand: "tmux attach-session -t '$0'",
      attach: null,
      inputReady: true,
      inputMode: null,
      canRestart: false,
      paneNumber: 1,
      paneLabel: null,
      plain: false,
      program: null,
      isShell: false,
      lastActivityAt: null,
      lastActivitySource: null,
      stateChangedAt: null,
      stateChangedExact: false,
      stateChangeSeq: 0,
      sessionStartedAt: null,
      lastAssistantAt: null,
      model: null,
      cache: null,
      finishedUnseen: false,
      sessionRef: null,
      blockingSubprocess: null,
      pendingDecision: null,
      lastReply: null,
      ...overrides,
    },
    workspace: { id: "tmux:ws:$0", number: 1, label: "repo", cwd: "/repo", backend: "tmux" },
    tab: { id: "tmux:tab:$0:@1", number: 1, label: "main" },
    tabPanes: 1,
  };
}

describe("Experimental labels for Rex and Generic (Phase 3A-1)", () => {
  it("classifies only Rex and Generic as experimental and formats plain labels idempotently", () => {
    expect(EXPERIMENTAL_TAG).toBe("Experimental");
    expect(EXPERIMENTAL_SUFFIX).toBe("(Experimental)");

    expect(isExperimentalBackend("rex")).toBe(true);
    expect(isExperimentalBackend("herdr-core")).toBe(false);
    expect(isExperimentalBackend("tmux")).toBe(false);
    expect(isExperimentalBackend(null)).toBe(false);
    expect(isExperimentalBackend(undefined)).toBe(false);

    expect(isExperimentalHarness("generic")).toBe(true);
    expect(isExperimentalHarness("mux-generic")).toBe(true);
    expect(isExperimentalHarness("Generic")).toBe(true);
    expect(isExperimentalHarness("claude")).toBe(false);
    expect(isExperimentalHarness("codex")).toBe(false);
    expect(isExperimentalHarness("agy")).toBe(false);
    expect(isExperimentalHarness("pi")).toBe(false);
    expect(isExperimentalHarness("mux-claude")).toBe(false);
    expect(isExperimentalHarness(null)).toBe(false);

    expect(withExperimentalLabel("Generic", true)).toBe("Generic (Experimental)");
    expect(withExperimentalLabel("Generic (Experimental)", true)).toBe("Generic (Experimental)");
    expect(withExperimentalLabel("Claude Code", false)).toBe("Claude Code");

    expect(baseBackendName("herdr-core")).toBe("herdr-core");
    expect(baseBackendName("rex")).toBe("Rex");
    expect(baseBackendName("tmux")).toBe("tmux");

    expect(formatBackendChoiceLabel("herdr-core")).toBe("herdr-core");
    expect(formatBackendChoiceLabel("rex")).toBe("Rex (Experimental)");
    expect(formatBackendChoiceLabel("tmux")).toBe("tmux");
    expect(formatBackendChoiceLabel("herdr-core", { unavailable: true })).toBe("herdr-core (unavailable)");
    expect(formatBackendChoiceLabel("rex", { unavailable: true })).toBe("Rex (Experimental, unavailable)");
    expect(formatBackendChoiceLabel("tmux", { unavailable: true })).toBe("tmux (unavailable)");
  });

  it("preserves all backend, setting, and provider IDs unchanged", () => {
    expect(backendKindSchema.options).toEqual(["herdr-core", "tmux", "rex"]);
    expect([...BACKEND_MODES]).toEqual(["auto", "herdr-core", "tmux", "rex"]);
    expect([...LAUNCH_BACKENDS]).toEqual(["auto", "herdr-core", "rex", "tmux"]);

    const providers = harnesses.map((adapter) => createMuxProvider(adapter, async () => "/tmp/unused.sock"));
    expect(providers.map((p) => p.id).sort()).toEqual(["mux-agy", "mux-claude", "mux-codex", "mux-generic", "mux-pi"]);

    const genericProvider = providers.find((p) => p.id === "mux-generic")!;
    expect(genericProvider.label).toBe("Generic (Mux · Experimental)");
    expect(genericProvider.description).toContain("Experimental");
    expect(genericProvider.description).toContain("Rex (Experimental)");

    for (const provider of providers) {
      if (provider.id === "mux-generic") continue;
      expect(provider.label).not.toContain("Experimental");
      expect(provider.description).toContain("Rex (Experimental)");
    }
  });

  it("marks Rex as Experimental across client display helpers, filters, sort options, and header summaries", () => {
    expect(backendLabel("herdr-core")).toBe("herdr-core");
    expect(backendLabel("rex")).toBe("Rex (Experimental)");
    expect(backendLabel("tmux")).toBe("tmux");

    expect(backendModeLabel("auto")).toBe("Auto (herdr-core + Rex (Experimental) + tmux)");
    expect(backendModeLabel("rex")).toBe("Rex (Experimental) only");
    expect(backendModeLabel("herdr-core")).toBe("herdr-core only");
    expect(backendModeLabel("tmux")).toBe("tmux only");

    expect(BACKEND_FILTERS).toEqual([
      { id: "herdr-core", label: "herdr-core" },
      { id: "rex", label: "Rex (Experimental)" },
      { id: "tmux", label: "tmux" },
    ]);

    const backendGroupOption = OVERVIEW_GROUP_OPTIONS.find((opt) => opt.id === "backend")!;
    expect(backendGroupOption.description).toBe("herdr-core, Rex (Experimental), tmux");

    const summaryWithRex = backendSummary(
      { status: "connected" },
      {
        mode: "auto",
        herdrCore: { enabled: true, available: true, version: "0.3.0", terminals: 1, error: null },
        rex: { enabled: true, available: true, version: "1.0.0", sessions: 1, error: null },
        tmux: { enabled: true, available: true, version: "3.4", sessions: 1, error: null },
      },
    );
    expect(summaryWithRex).toEqual({
      tone: "success",
      text: "herdr-core · Rex (Experimental) · tmux",
    });

    const summaryWithoutRex = backendSummary(
      { status: "connected" },
      {
        mode: "auto",
        herdrCore: { enabled: true, available: true, version: "0.3.0", terminals: 1, error: null },
        rex: { enabled: true, available: false, reason: "not_installed", configured: false, wasAvailable: false, version: null, sessions: 0, error: null },
        tmux: { enabled: true, available: true, version: "3.4", sessions: 1, error: null },
      },
    );
    expect(summaryWithoutRex).toEqual({
      tone: "success",
      text: "herdr-core · tmux",
    });

    expect(
      describeBackends({
        mode: "rex",
        rex: { enabled: true, available: false, version: null, sessions: 0, error: "not running" },
        tmux: { enabled: false, available: false, version: null, sessions: 0, error: null },
      }),
    ).toEqual([
      "Backend mode: Rex (Experimental) only",
      "Rex (Experimental): unavailable (not running)",
      "tmux: disabled",
    ]);
  });

  it("marks Generic agents as experimental in harnessBadgeSpec, agentSpeech, and Health Check", () => {
    const genericSpec = harnessBadgeSpec({ kind: "opencode", harness: "Generic", provider: "mux-generic" });
    expect(genericSpec).toMatchObject({ id: "generic", label: "opencode", experimental: true });

    const claudeSpec = harnessBadgeSpec({ kind: "claude", harness: "Claude Code", provider: "mux-claude" });
    expect(claudeSpec).toMatchObject({ id: "claude", label: "Claude Code" });
    expect(claudeSpec?.experimental).toBeUndefined();

    const now = Date.parse("2026-12-13T12:00:00Z");
    const noCache = classifyCache(null, "idle", now);
    expect(agentSpeech(sampleFlatAgent(), "Fix build", noCache, now)).toContain("experimental");
    expect(
      agentSpeech(
        sampleFlatAgent({ kind: "claude", harness: "Claude Code", provider: "mux-claude" }),
        "Fix build",
        noCache,
        now,
      ),
    ).not.toContain("experimental");

    const diag: Diagnostics = {
      pluginVersion: "0.4.0",
      nodeVersion: "v22.14.0",
      piEnabled: true,
      backend: { connected: true, version: "tmux 3.4", error: null },
      backends: {
        mode: "auto",
        herdrCore: { enabled: true, available: false, reason: "not_running", configured: false, wasAvailable: false, version: null, terminals: 0, error: null },
        rex: { enabled: true, available: true, reason: "ready", configured: false, wasAvailable: true, version: "1.0.1", sessions: 1, error: null },
        tmux: { enabled: true, available: true, reason: "ready", configured: false, wasAvailable: true, version: "3.4", sessions: 1, error: null },
      },
      enabledHarnesses: { claude: true, codex: true, agy: true, pi: true, generic: true },
      compatWarnings: [
        { dependency: "generic", baseline: "1.0", detected: "0.9", reason: "older", message: "Generic screen sample warning." },
      ],
      companion: { state: "current", path: "~/.pi/agent/extensions/paseo-mux-pi-input.ts" },
      agents: [],
      counts: { agents: 0, inputReady: 0, readOnly: 0, unknown: 0 },
    };
    const report = buildHealthCheckReport(diag);
    expect(report.backends.rows.map((r) => [r.backend, r.label, r.experimental])).toEqual([
      ["herdr-core", "herdr-core", false],
      ["rex", "Rex", true],
      ["tmux", "tmux", false],
    ]);
    const genericAgentRow = report.agents.find((a) => a.id === "generic");
    expect(genericAgentRow).toMatchObject({ id: "generic", label: "Generic", experimental: true });
    for (const row of report.agents) {
      if (row.id === "generic") continue;
      expect(row.experimental).toBe(false);
    }
  });
});
