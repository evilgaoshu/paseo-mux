import { describe, expect, it } from "vitest";
import {
  EXPERIMENTAL_TAG,
  baseBackendName,
  formatBackendChoiceLabel,
  isExperimentalBackend,
} from "../shared/experimental.js";
import { BACKEND_MODES, LAUNCH_BACKENDS } from "../shared/settings.js";
import { backendKindSchema, type Diagnostics } from "../shared/rpc.js";
import { harnesses } from "../server/harness/registry.js";
import { createMuxProvider } from "../server/provider.js";
import { backendModeLabel } from "../client/backend-health.js";
import { buildHealthCheckReport } from "../client/health-check.js";
import { backendLabel } from "../client/helpers-backend.js";
import { BACKEND_FILTERS, OVERVIEW_GROUP_OPTIONS } from "../client/view.js";
import { backendSummary } from "../client/view-summary.js";

describe("Experimental labels for Rex (Phase 3A-1)", () => {
  it("classifies only Rex as experimental", () => {
    expect(EXPERIMENTAL_TAG).toBe("Experimental");

    expect(isExperimentalBackend("rex")).toBe(true);
    expect(isExperimentalBackend("herdr-core")).toBe(false);
    expect(isExperimentalBackend("tmux")).toBe(false);
    expect(isExperimentalBackend(null)).toBe(false);
    expect(isExperimentalBackend(undefined)).toBe(false);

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
    expect(providers.map((p) => p.id).sort()).toEqual(["mux-agy", "mux-claude", "mux-codex", "mux-pi"]);

    for (const provider of providers) {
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
  });

  it("marks only Rex as experimental in Health Check", () => {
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
      enabledHarnesses: { claude: true, codex: true, agy: true, pi: true },
      compatWarnings: [],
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
  });
});
