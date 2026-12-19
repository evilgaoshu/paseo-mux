import { describe, expect, it } from "vitest";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { ModelCache, supportsConfigure, supportsConfigureModel, supportsConfigureThinking } from "../server/config.js";
import { launchAgent, LaunchError } from "../server/launch.js";
import { createMuxProvider } from "../server/provider.js";
import { capabilitiesFor } from "../server/session-types.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { agyLaunchArgs } from "../server/harness/agy/models.js";
import { AGY_PERMISSION_MODES, agyModeLaunchArgs } from "../server/harness/agy/modes.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { claudeLaunchArgs } from "../server/harness/claude/models.js";
import { CLAUDE_PERMISSION_MODES, claudeModeLaunchArgs } from "../server/harness/claude/modes.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { codexLaunchArgs } from "../server/harness/codex/models.js";
import { CODEX_PERMISSION_MODES, codexModeLaunchArgs } from "../server/harness/codex/modes.js";
import { genericAdapter } from "../server/harness/generic/adapter.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { MUX_WORKSPACE_OPTION, NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import { mockBackendRequest } from "./fake-backend.js";
import { makeFakeAdapter } from "./fake-harness.js";

const BASE_CONFIG: ProviderSessionConfig = {
  cwd: "/work",
  env: {},
  mcpServers: {},
  settings: {},
  persist: true,
};

describe("permission mode catalogs", () => {
  it("exposes locked Claude Code permission mode IDs, metadata, and defaultMode", () => {
    expect(claudeAdapter.permissionModes).toBe(CLAUDE_PERMISSION_MODES);
    expect(CLAUDE_PERMISSION_MODES.defaultMode).toBe("default");
    expect(CLAUDE_PERMISSION_MODES.modes).toEqual([
      {
        id: "plan",
        label: "Plan Mode",
        description: "Analyze the codebase without executing tools or edits",
        icon: "ShieldEllipsis",
        colorTier: "planning",
        permissionTier: "planning",
      },
      {
        id: "default",
        label: "Always Ask",
        description: "Prompts for permission the first time a tool is used",
        icon: "Shield",
        colorTier: "safe",
        permissionTier: "safe",
      },
      {
        id: "acceptEdits",
        label: "Accept File Edits",
        description: "Automatically approves edit-focused tools without prompting",
        icon: "ShieldPlus",
        colorTier: "moderate",
        permissionTier: "moderate",
      },
      {
        id: "auto",
        label: "Auto mode",
        description: "Uses a model classifier to review permission prompts automatically",
        icon: "ShieldCheck",
        colorTier: "moderate",
        permissionTier: "moderate",
      },
      {
        id: "bypassPermissions",
        label: "Bypass",
        description: "Skip all permission prompts (use with caution)",
        icon: "ShieldOff",
        colorTier: "dangerous",
        permissionTier: "dangerous",
        isUnattended: true,
      },
    ]);
  });

  it("exposes locked Codex permission mode IDs, metadata, and defaultMode", () => {
    expect(codexAdapter.permissionModes).toBe(CODEX_PERMISSION_MODES);
    expect(CODEX_PERMISSION_MODES.defaultMode).toBe("auto");
    expect(CODEX_PERMISSION_MODES.modes).toEqual([
      {
        id: "read-only",
        label: "Read-only",
        description: "Read files without editing or running mutating commands.",
        icon: "Shield",
        colorTier: "safe",
        permissionTier: "safe",
      },
      {
        id: "auto",
        label: "Default Permissions",
        description: "Edit files and run commands with Codex's default approval flow.",
        icon: "Shield",
        colorTier: "moderate",
        permissionTier: "moderate",
      },
      {
        id: "auto-review",
        label: "Auto-review",
        description:
          "Same workspace-write permissions as Default, but eligible `on-request` approvals are routed through the auto-reviewer subagent.",
        icon: "ShieldCheck",
        colorTier: "moderate",
        permissionTier: "moderate",
      },
      {
        id: "full-access",
        label: "Full Access",
        description: "Edit files, run commands, and access the network without additional prompts.",
        icon: "ShieldOff",
        colorTier: "dangerous",
        permissionTier: "dangerous",
        isUnattended: true,
      },
    ]);
  });

  it("exposes locked Antigravity permission mode IDs, metadata, and defaultMode", () => {
    expect(agyAdapter.permissionModes).toBe(AGY_PERMISSION_MODES);
    expect(AGY_PERMISSION_MODES.defaultMode).toBe("auto");
    expect(AGY_PERMISSION_MODES.modes).toEqual([
      {
        id: "plan",
        label: "Plan Mode",
        description: "Research and plan with approval required before edits or commands.",
        icon: "ShieldEllipsis",
        colorTier: "planning",
        permissionTier: "safe",
      },
      {
        id: "accept-edits",
        label: "Accept File Edits",
        description: "Auto-approve file edits while still asking before commands.",
        icon: "ShieldPlus",
        colorTier: "moderate",
        permissionTier: "moderate",
      },
      {
        id: "auto",
        label: "Auto mode",
        description: "Auto-approve file edits and safe commands.",
        icon: "ShieldAlert",
        permissionTier: "dangerous",
        isUnattended: false,
      },
      {
        id: "full-access",
        label: "Full Access",
        description: "Auto-approve all tool permission requests without prompting (use with caution).",
        icon: "ShieldOff",
        colorTier: "dangerous",
        permissionTier: "dangerous",
        isUnattended: true,
      },
    ]);
  });

  it("leaves permissionModes unset on pi and generic so they expose empty modes", () => {
    for (const adapter of [piAdapter, genericAdapter]) {
      expect(adapter.permissionModes, adapter.id).toBeUndefined();
      const cache = new ModelCache({
        canLaunch: Boolean(adapter.launch),
        ...(adapter.permissionModes ? { permissionModes: adapter.permissionModes } : {}),
      });
      const catalog = cache.catalog();
      expect(catalog.modes, adapter.id).toEqual([]);
      expect(catalog.defaultMode, adapter.id).toBeUndefined();
    }
  });

  it("advertises session.configure on permission-mode adapters so Paseo surfaces the friendly refusal instead of a raw capability error", () => {
    for (const adapter of [claudeAdapter, agyAdapter]) {
      expect(capabilitiesFor(adapter), adapter.id).toContain("session.configure");
      expect(supportsConfigure(adapter), adapter.id).toBe(false);
      expect(supportsConfigureModel(adapter), adapter.id).toBe(false);
      expect(supportsConfigureThinking(adapter), adapter.id).toBe(false);
    }
    expect(capabilitiesFor(codexAdapter)).toContain("session.configure");
    expect(supportsConfigure(codexAdapter)).toBe(true);
    expect(supportsConfigureModel(codexAdapter)).toBe(true);
    expect(supportsConfigureThinking(codexAdapter)).toBe(false);
    expect(capabilitiesFor(piAdapter)).toContain("session.configure");
    expect(supportsConfigure(piAdapter)).toBe(true);
    expect(supportsConfigureModel(piAdapter)).toBe(true);
    expect(supportsConfigureThinking(piAdapter)).toBe(true);
    expect(capabilitiesFor(genericAdapter)).not.toContain("session.configure");
    expect(supportsConfigure(genericAdapter)).toBe(false);
  });

  it("propagates permissionModes in ModelCache.catalog() even before model discovery and with observed runtime models", () => {
    const cache = new ModelCache({ canLaunch: true, permissionModes: CLAUDE_PERMISSION_MODES });
    const cold = cache.catalog();
    expect(cold.modes).toEqual(CLAUDE_PERMISSION_MODES.modes);
    expect(cold.defaultMode).toBe("default");

    cache.observeRuntime("claude-sonnet-4-5", "high");
    const observed = cache.catalog();
    expect(observed.modes).toEqual(CLAUDE_PERMISSION_MODES.modes);
    expect(observed.defaultMode).toBe("default");
  });

  it("emits adapter.permissionModes.modes from handleDraftControlsProbe instead of modes: []", async () => {
    const adapter = {
      ...makeFakeAdapter(),
      launch: { kind: "fake", args: () => [] },
      permissionModes: CLAUDE_PERMISSION_MODES,
    };
    const provider = createMuxProvider(adapter, async () => "/tmp/unused.sock", {
      ignoreDraftControlsProbe: true,
    });
    const conn = await provider.connect({
      versions: [1],
      capabilities: ["session.list", "session.persistence", "prompt.message"],
    });
    const events: ProviderEvent[] = [];
    conn.onEvent((event) => events.push(event));

    await conn.send({
      type: "session.open",
      requestId: "probe-1",
      sessionId: "s-probe",
      history: "skip",
      config: {
        ...BASE_CONFIG,
        providerOptions: { [MUX_WORKSPACE_OPTION]: "tmux:ws:$0" },
      },
    });
    const configEvent = events.find((event) => event.type === "session.config");
    expect(configEvent?.type).toBe("session.config");
    if (configEvent?.type === "session.config") {
      expect(configEvent.config.modes).toEqual(CLAUDE_PERMISSION_MODES.modes);
    }
    await conn.close();
  });
});

describe("permission mode launch argument mapping", () => {
  it("maps every allowlisted Claude mode strictly and rejects unknown modes", () => {
    expect(claudeModeLaunchArgs(undefined)).toEqual([]);
    expect(claudeModeLaunchArgs("")).toEqual([]);
    expect(claudeModeLaunchArgs("   ")).toEqual([]);

    for (const mode of ["plan", "default", "acceptEdits", "auto", "bypassPermissions"] as const) {
      expect(claudeModeLaunchArgs(mode)).toEqual(["--permission-mode", mode]);
      expect(claudeLaunchArgs({ model: NATIVE_DEFAULT_MODEL, mode })).toEqual(["--permission-mode", mode]);
      expect(claudeAdapter.launch!.args({ ...BASE_CONFIG, model: "sonnet", thinkingOption: "high", mode })).toEqual([
        "--model",
        "sonnet",
        "--effort",
        "high",
        "--permission-mode",
        mode,
      ]);
    }

    for (const bad of ["bogus", "dontAsk", "manual", "--dangerously-skip-permissions", "toString", "constructor"]) {
      expect(() => claudeModeLaunchArgs(bad), bad).toThrow(/Unsupported Claude Code permission mode/);
      expect(() => claudeLaunchArgs({ model: "sonnet", mode: bad }), bad).toThrow(/Unsupported Claude Code permission mode/);
      expect(() => claudeAdapter.launch!.args({ ...BASE_CONFIG, mode: bad }), bad).toThrow(
        /Unsupported Claude Code permission mode/,
      );
    }
  });

  it("maps every allowlisted Codex mode strictly, never emits --full-auto, and rejects unknown modes", () => {
    expect(codexModeLaunchArgs(undefined)).toEqual([]);
    expect(codexModeLaunchArgs("")).toEqual([]);
    expect(codexModeLaunchArgs("   ")).toEqual([]);

    const expected: ReadonlyArray<readonly [string, readonly string[]]> = [
      ["read-only", ["-a", "on-request", "-s", "read-only"]],
      ["auto", ["-a", "on-request", "-s", "workspace-write"]],
      ["auto-review", ["--approve-for-me"]],
      ["full-access", ["-a", "never", "-s", "danger-full-access"]],
    ];

    for (const [mode, flags] of expected) {
      expect(codexModeLaunchArgs(mode), mode).toEqual(flags);
      expect(flags, `${mode} must never emit removed --full-auto`).not.toContain("--full-auto");
      expect(codexLaunchArgs({ model: NATIVE_DEFAULT_MODEL, mode }), mode).toEqual(flags);
      expect(codexAdapter.launch!.args({ ...BASE_CONFIG, model: "gpt-5.4", thinkingOption: "high", mode }), mode).toEqual([
        "--model",
        "gpt-5.4",
        "-c",
        "model_reasoning_effort=high",
        ...flags,
      ]);
    }

    for (const bad of ["bogus", "full-auto", "plan", "bypassPermissions", "toString", "constructor"]) {
      expect(() => codexModeLaunchArgs(bad), bad).toThrow(/Unsupported Codex permission mode/);
      expect(() => codexLaunchArgs({ model: "gpt-5.4", mode: bad }), bad).toThrow(/Unsupported Codex permission mode/);
      expect(() => codexAdapter.launch!.args({ ...BASE_CONFIG, mode: bad }), bad).toThrow(
        /Unsupported Codex permission mode/,
      );
    }
  });

  it("maps every allowlisted Antigravity mode strictly and rejects unknown modes", () => {
    expect(agyModeLaunchArgs(undefined)).toEqual([]);
    expect(agyModeLaunchArgs("")).toEqual([]);
    expect(agyModeLaunchArgs("   ")).toEqual([]);

    const expected: ReadonlyArray<readonly [string, readonly string[]]> = [
      ["plan", ["--mode", "plan"]],
      ["accept-edits", ["--mode", "accept-edits"]],
      ["auto", ["--mode", "auto"]],
      ["full-access", ["--dangerously-skip-permissions"]],
    ];

    for (const [mode, flags] of expected) {
      expect(agyModeLaunchArgs(mode), mode).toEqual(flags);
      expect(agyLaunchArgs({ model: NATIVE_DEFAULT_MODEL, mode }), mode).toEqual(flags);
      expect(agyAdapter.launch!.args({ ...BASE_CONFIG, model: "gemini-4-neon", thinkingOption: "high", mode }), mode).toEqual([
        "--model",
        "gemini-4-neon",
        "--effort",
        "high",
        ...flags,
      ]);
    }

    for (const bad of ["bogus", "default", "acceptEdits", "bypassPermissions", "--mode", "toString", "constructor"]) {
      expect(() => agyModeLaunchArgs(bad), bad).toThrow(/Unsupported Antigravity permission mode/);
      expect(() => agyLaunchArgs({ model: "gemini-4-neon", mode: bad }), bad).toThrow(
        /Unsupported Antigravity permission mode/,
      );
      expect(() => agyAdapter.launch!.args({ ...BASE_CONFIG, mode: bad }), bad).toThrow(
        /Unsupported Antigravity permission mode/,
      );
    }
  });

  it("rejects unknown config.mode in launchAgent before spawning any pane or making any backend call", async () => {
    const calls: string[] = [];
    const request = mockBackendRequest(async (method) => {
      calls.push(method);
      return {};
    });

    for (const adapter of [claudeAdapter, codexAdapter, agyAdapter]) {
      await expect(
        launchAgent(
          { request, checkDirectory: async () => undefined },
          adapter,
          { ...BASE_CONFIG, mode: "invalid-mode" },
          new AbortController().signal,
        ),
      ).rejects.toSatisfy((error: unknown) => {
        return (
          error instanceof LaunchError &&
          error.code === "start_rejected" &&
          error.resources === undefined &&
          /Unsupported .* permission mode: invalid-mode/.test(error.message)
        );
      });
    }
    expect(calls).toEqual([]);
  });
});
