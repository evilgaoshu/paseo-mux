import type { ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import { agyLaunchArgs } from "../server/harness/agy/models.js";
import { claudeLaunchArgs } from "../server/harness/claude/models.js";
import { codexLaunchArgs } from "../server/harness/codex/models.js";
import { piLaunchArgs } from "../server/harness/pi/models.js";
import {
  argvAlreadyHasFlagPairs,
  isLaunchConfigUnchangedForInProcessReset,
  planInPaneResetConfig,
  sameStringArray,
  stripClearedConfigFlagsFromArgv,
} from "../server/reset-config.js";

const BASE_CONFIG: ProviderSessionConfig = {
  cwd: "/repo",
  env: { PASEO_AGENT_ID: "agent-2" },
  mcpServers: {},
  settings: {},
  persist: true,
};

describe("sameStringArray", () => {
  it("compares lengths and element order strictly", () => {
    expect(sameStringArray([], [])).toBe(true);
    expect(sameStringArray(["--model", "opus"], ["--model", "opus"])).toBe(true);
    expect(sameStringArray(["--model", "opus"], ["--model", "sonnet"])).toBe(false);
    expect(sameStringArray(["--model", "opus"], ["--model"])).toBe(false);
    expect(sameStringArray(["a", "b"], ["b", "a"])).toBe(false);
  });
});

describe("argvAlreadyHasFlagPairs", () => {
  it("matches last active flag value across separate and = forms and stops at --", () => {
    expect(argvAlreadyHasFlagPairs(undefined, [])).toBe(true);
    expect(argvAlreadyHasFlagPairs(undefined, ["--model", "opus"])).toBe(false);
    expect(argvAlreadyHasFlagPairs(["claude"], ["--model", "opus"])).toBe(false);
    expect(argvAlreadyHasFlagPairs(["claude", "--model", "opus"], ["--model"])).toBe(false);
    expect(argvAlreadyHasFlagPairs(["claude", "--model", "opus"], ["model", "opus"])).toBe(false);

    expect(argvAlreadyHasFlagPairs(["claude", "--model", "sonnet", "--model", "opus"], ["--model", "opus"])).toBe(true);
    expect(argvAlreadyHasFlagPairs(["claude", "--model", "sonnet", "--model", "opus"], ["--model", "sonnet"])).toBe(
      false,
    );
    expect(argvAlreadyHasFlagPairs(["claude", "--model=opus", "--effort=high"], ["--model", "opus", "--effort", "high"])).toBe(
      true,
    );
    expect(argvAlreadyHasFlagPairs(["claude", "--", "--model", "opus"], ["--model", "opus"])).toBe(false);
    expect(
      argvAlreadyHasFlagPairs(
        ["codex", "-c", "approval_policy=on-request", "-c", "model_reasoning_effort=high"],
        ["-c", "model_reasoning_effort=high"],
      ),
    ).toBe(true);
    expect(
      argvAlreadyHasFlagPairs(
        ["codex", "-c", "model_reasoning_effort=high", "-c", "approval_policy=on-request"],
        ["-c", "model_reasoning_effort=high"],
      ),
    ).toBe(true);
    expect(
      argvAlreadyHasFlagPairs(
        ["codex", "-c", "model_reasoning_effort=high", "-c", "model_reasoning_effort=low"],
        ["-c", "model_reasoning_effort=high"],
      ),
    ).toBe(false);
  });
});

describe("isLaunchConfigUnchangedForInProcessReset", () => {
  it("treats undefined or blank whitespace model/thinkingOption as unspecified (unchanged)", () => {
    const origin = { terminalId: "hc:t1", model: "claude-opus-4-6", thinkingOption: "high" };
    expect(isLaunchConfigUnchangedForInProcessReset(claudeLaunchArgs, BASE_CONFIG, origin, undefined)).toBe(true);
    expect(
      isLaunchConfigUnchangedForInProcessReset(
        claudeLaunchArgs,
        { ...BASE_CONFIG, model: "   ", thinkingOption: "\t " },
        origin,
        undefined,
      ),
    ).toBe(true);
  });

  it("treats switching to native-default away from an explicit origin.model as changed across all adapters", () => {
    for (const [label, launchArgsFn, originModel] of [
      ["claude", claudeLaunchArgs, "claude-opus-4-6"],
      ["codex", codexLaunchArgs, "gpt-5.4"],
      ["pi", piLaunchArgs, "anthropic/claude-sonnet-4-5"],
      ["agy", agyLaunchArgs, "gemini-4-neon"],
      ["mock-naive", (cfg: ProviderSessionConfig) => (cfg.model ? ["--model", cfg.model] : []), "custom-model"],
    ] as const) {
      expect(
        isLaunchConfigUnchangedForInProcessReset(
          launchArgsFn,
          { ...BASE_CONFIG, model: NATIVE_DEFAULT_MODEL },
          { terminalId: "hc:t1", model: originModel },
          ["agent"],
        ),
        `${label}: native-default vs origin.model`,
      ).toBe(false);

      expect(
        isLaunchConfigUnchangedForInProcessReset(
          launchArgsFn,
          { ...BASE_CONFIG, model: `  ${NATIVE_DEFAULT_MODEL}  `, thinkingOption: "high" },
          { terminalId: "hc:t1", model: originModel, thinkingOption: "high" },
          ["agent"],
        ),
        `${label}: whitespace-padded native-default with matching thinkingOption`,
      ).toBe(false);
    }
  });

  it("handles native-default with legacy origin (no origin.model) by checking leaderArgv for active model flags", () => {
    const legacyOrigin = { terminalId: "hc:t1" };
    const nativeCfg = { ...BASE_CONFIG, model: NATIVE_DEFAULT_MODEL };

    // Clean argv with no model flag -> unchanged.
    expect(isLaunchConfigUnchangedForInProcessReset(claudeLaunchArgs, nativeCfg, legacyOrigin, ["claude"])).toBe(true);
    expect(
      isLaunchConfigUnchangedForInProcessReset(
        claudeLaunchArgs,
        nativeCfg,
        legacyOrigin,
        ["claude", "--dangerously-skip-permissions"],
      ),
    ).toBe(true);
    expect(
      isLaunchConfigUnchangedForInProcessReset(
        claudeLaunchArgs,
        nativeCfg,
        legacyOrigin,
        ["claude", "--", "--model", "opus"],
      ),
    ).toBe(true);

    // Active --model or -m flag -> changed (must restart without model flag).
    expect(
      isLaunchConfigUnchangedForInProcessReset(claudeLaunchArgs, nativeCfg, legacyOrigin, ["claude", "--model", "opus"]),
    ).toBe(false);
    expect(
      isLaunchConfigUnchangedForInProcessReset(claudeLaunchArgs, nativeCfg, legacyOrigin, ["claude", "--model=opus"]),
    ).toBe(false);
    expect(
      isLaunchConfigUnchangedForInProcessReset(codexLaunchArgs, nativeCfg, legacyOrigin, ["codex", "-m", "gpt-5.4"]),
    ).toBe(false);
    expect(
      isLaunchConfigUnchangedForInProcessReset(
        codexLaunchArgs,
        nativeCfg,
        legacyOrigin,
        ["node", "/usr/local/lib/node_modules/@openai/codex/bin/codex.js", "-m", "gpt-5.4"],
      ),
    ).toBe(false);

    // Unreadable/missing argv fails closed (cannot prove no --model flag was passed).
    expect(isLaunchConfigUnchangedForInProcessReset(claudeLaunchArgs, nativeCfg, legacyOrigin, undefined)).toBe(false);
    expect(isLaunchConfigUnchangedForInProcessReset(claudeLaunchArgs, nativeCfg, legacyOrigin, null)).toBe(false);
    expect(isLaunchConfigUnchangedForInProcessReset(claudeLaunchArgs, nativeCfg, legacyOrigin, [])).toBe(false);
  });

  it("treats switching to a thinking option that produces empty launch args (Claude off) as changed when origin/argv had effort", () => {
    // Claude `off` produces [] while `high` produces ["--effort", "high"].
    expect(
      isLaunchConfigUnchangedForInProcessReset(
        claudeLaunchArgs,
        { ...BASE_CONFIG, thinkingOption: "off" },
        { terminalId: "hc:t1", thinkingOption: "high" },
        ["claude"],
      ),
    ).toBe(false);

    // Even when model matches origin.model, switching thinkingOption high -> off must return false.
    expect(
      isLaunchConfigUnchangedForInProcessReset(
        claudeLaunchArgs,
        { ...BASE_CONFIG, model: "claude-opus-4-6", thinkingOption: "off" },
        { terminalId: "hc:t1", model: "claude-opus-4-6", thinkingOption: "high" },
        ["claude"],
      ),
    ).toBe(false);

    // Matching Claude `off` -> `off` is unchanged.
    expect(
      isLaunchConfigUnchangedForInProcessReset(
        claudeLaunchArgs,
        { ...BASE_CONFIG, model: "claude-opus-4-6", thinkingOption: "off" },
        { terminalId: "hc:t1", model: "claude-opus-4-6", thinkingOption: "off" },
        ["claude"],
      ),
    ).toBe(true);

    // Legacy origin without thinkingOption: check leaderArgv for active effort/thinking flags.
    const legacy = { terminalId: "hc:t1" };
    const offCfg = { ...BASE_CONFIG, thinkingOption: "off" };
    expect(
      isLaunchConfigUnchangedForInProcessReset(claudeLaunchArgs, offCfg, legacy, ["claude", "--effort", "high"]),
    ).toBe(false);
    expect(
      isLaunchConfigUnchangedForInProcessReset(claudeLaunchArgs, offCfg, legacy, ["claude", "--effort=high"]),
    ).toBe(false);
    expect(isLaunchConfigUnchangedForInProcessReset(claudeLaunchArgs, offCfg, legacy, ["claude"])).toBe(true);
    expect(isLaunchConfigUnchangedForInProcessReset(claudeLaunchArgs, offCfg, legacy, undefined)).toBe(false);

    // Codex `off` maps to `-c model_reasoning_effort=none`.
    expect(
      isLaunchConfigUnchangedForInProcessReset(
        codexLaunchArgs,
        { ...BASE_CONFIG, thinkingOption: "off" },
        { terminalId: "hc:c1", thinkingOption: "high" },
        ["codex"],
      ),
    ).toBe(false);
    expect(
      isLaunchConfigUnchangedForInProcessReset(
        codexLaunchArgs,
        { ...BASE_CONFIG, thinkingOption: "off" },
        { terminalId: "hc:c1", thinkingOption: "none" },
        ["codex"],
      ),
    ).toBe(true);
  });

  it("prefers origin over stale launch argv and falls back to leaderArgv for legacy origin", () => {
    expect(
      isLaunchConfigUnchangedForInProcessReset(
        claudeLaunchArgs,
        { ...BASE_CONFIG, model: "sonnet", thinkingOption: "high" },
        { terminalId: "hc:t1", model: "claude-opus-4-6", thinkingOption: "high" },
        ["claude", "--model", "sonnet", "--effort", "high"],
      ),
    ).toBe(false);

    expect(
      isLaunchConfigUnchangedForInProcessReset(
        claudeLaunchArgs,
        { ...BASE_CONFIG, model: "sonnet", thinkingOption: "high" },
        { terminalId: "hc:t1" },
        ["claude", "--model", "sonnet", "--effort", "high"],
      ),
    ).toBe(true);

    expect(
      isLaunchConfigUnchangedForInProcessReset(
        claudeLaunchArgs,
        { ...BASE_CONFIG, model: "sonnet", thinkingOption: "high" },
        { terminalId: "hc:t1" },
        ["claude", "--model", "opus", "--effort", "high"],
      ),
    ).toBe(false);
  });
});

describe("stripClearedConfigFlagsFromArgv & planInPaneResetConfig", () => {
  it("strips prior model/effort flags when explicitly switching to native-default or empty-arg thinking", () => {
    expect(
      stripClearedConfigFlagsFromArgv(
        claudeLaunchArgs,
        { ...BASE_CONFIG, model: NATIVE_DEFAULT_MODEL, thinkingOption: "off" },
        ["claude", "--dangerously-skip-permissions", "--model", "opus", "--effort=high", "--", "--model", "keep"],
      ),
    ).toEqual(["claude", "--dangerously-skip-permissions", "--", "--model", "keep"]);

    expect(
      stripClearedConfigFlagsFromArgv(
        codexLaunchArgs,
        { ...BASE_CONFIG, model: NATIVE_DEFAULT_MODEL },
        ["codex", "--full-auto", "-m", "gpt-5.4", "-c", "model_reasoning_effort=high"],
      ),
    ).toEqual(["codex", "--full-auto", "-c", "model_reasoning_effort=high"]);

    // Unspecified config leaves argv untouched.
    const argv = ["claude", "--model", "opus", "--effort", "high"];
    expect(stripClearedConfigFlagsFromArgv(claudeLaunchArgs, BASE_CONFIG, argv)).toBe(argv);
  });

  it("plans safe configureChanges and stage2Config without ever leaking native-default", () => {
    const switchingToDefault = planInPaneResetConfig(
      piLaunchArgs,
      { ...BASE_CONFIG, model: NATIVE_DEFAULT_MODEL, thinkingOption: "high" },
      { terminalId: "hc:p1", model: "anthropic/claude-sonnet-4-5", thinkingOption: "high" },
      ["pi", "--model", "anthropic/claude-sonnet-4-5"],
    );
    expect(switchingToDefault.unchanged).toBe(false);
    expect(switchingToDefault.canUseLiveConfigure).toBe(false);
    expect(switchingToDefault.configureChanges).toEqual({ thinkingLevel: "high" });
    expect(switchingToDefault.stage2Config.model).toBeUndefined();

    const stayingDefaultChangingThinking = planInPaneResetConfig(
      piLaunchArgs,
      { ...BASE_CONFIG, model: NATIVE_DEFAULT_MODEL, thinkingOption: "high" },
      { terminalId: "hc:p1", thinkingOption: "low" },
      ["pi"],
    );
    expect(stayingDefaultChangingThinking.unchanged).toBe(false);
    expect(stayingDefaultChangingThinking.canUseLiveConfigure).toBe(true);
    expect(stayingDefaultChangingThinking.configureChanges).toEqual({ thinkingLevel: "high" });
    expect(stayingDefaultChangingThinking.stage2Config.model).toBeUndefined();

    const stayingDefaultOnly = planInPaneResetConfig(
      piLaunchArgs,
      { ...BASE_CONFIG, model: NATIVE_DEFAULT_MODEL },
      { terminalId: "hc:p1" },
      ["pi"],
    );
    expect(stayingDefaultOnly.unchanged).toBe(true);
    expect(stayingDefaultOnly.configureChanges).toBeNull();
  });
});
