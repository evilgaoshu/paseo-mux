import type { ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import { agyLaunchArgs } from "../server/harness/agy/models.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { buildClaudeCatalog, claudeLaunchArgs } from "../server/harness/claude/models.js";
import { codexLaunchArgs } from "../server/harness/codex/models.js";
import { piLaunchArgs } from "../server/harness/pi/models.js";
import {
  argvAlreadyHasFlags,
  canStage1TuiSlashConfigure,
  filterCompanionSyncChanges,
  normalizeResetInputs,
  planInPaneResetConfig,
  sameStringArray,
} from "../server/reset-config.js";
import { stripSessionArgsFromArgv } from "../server/backend/session-ref.js";

const isLaunchConfigUnchangedForInProcessReset = (...args: Parameters<typeof planInPaneResetConfig>): boolean =>
  planInPaneResetConfig(...args).unchanged;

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

describe("argvAlreadyHasFlags", () => {
  it("matches last active flag value across separate, =, and standalone boolean forms and stops at --", () => {
    expect(argvAlreadyHasFlags(undefined, [])).toBe(true);
    expect(argvAlreadyHasFlags(undefined, ["--model", "opus"])).toBe(false);
    expect(argvAlreadyHasFlags(["claude"], ["--model", "opus"])).toBe(false);
    expect(argvAlreadyHasFlags(["claude", "--model", "opus"], ["--model"])).toBe(false);
    expect(argvAlreadyHasFlags(["claude", "--model", "opus"], ["model", "opus"])).toBe(false);

    expect(argvAlreadyHasFlags(["claude", "--model", "sonnet", "--model", "opus"], ["--model", "opus"])).toBe(true);
    expect(argvAlreadyHasFlags(["claude", "--model", "sonnet", "--model", "opus"], ["--model", "sonnet"])).toBe(
      false,
    );
    expect(argvAlreadyHasFlags(["claude", "--model=opus", "--effort=high"], ["--model", "opus", "--effort", "high"])).toBe(
      true,
    );
    expect(argvAlreadyHasFlags(["claude", "--", "--model", "opus"], ["--model", "opus"])).toBe(false);
    expect(
      argvAlreadyHasFlags(
        ["codex", "-c", "approval_policy=on-request", "-c", "model_reasoning_effort=high"],
        ["-c", "model_reasoning_effort=high"],
      ),
    ).toBe(true);
    expect(
      argvAlreadyHasFlags(
        ["codex", "-c", "model_reasoning_effort=high", "-c", "approval_policy=on-request"],
        ["-c", "model_reasoning_effort=high"],
      ),
    ).toBe(true);
    expect(
      argvAlreadyHasFlags(
        ["codex", "-c", "model_reasoning_effort=high", "-c", "model_reasoning_effort=low"],
        ["-c", "model_reasoning_effort=high"],
      ),
    ).toBe(false);

    // Standalone boolean flags (e.g. Codex `--approve-for-me`).
    expect(argvAlreadyHasFlags(["codex", "--no-daemon", "--approve-for-me"], ["--approve-for-me"])).toBe(true);
    expect(
      argvAlreadyHasFlags(["codex", "--no-daemon", "--approve-for-me", "--model", "gpt-5.4"], ["--approve-for-me"]),
    ).toBe(true);
    expect(argvAlreadyHasFlags(["codex", "--no-daemon", "-a", "on-request", "-s", "workspace-write"], ["--approve-for-me"])).toBe(
      false,
    );
    expect(argvAlreadyHasFlags(["codex", "--", "--approve-for-me"], ["--approve-for-me"])).toBe(false);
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

  it("treats native-default without origin.model as unchanged whatever flags the running agent was started with", () => {
    // A pane bound from Paseo is created as `native-default`, and its muxOrigin carries no model until the
    // transcript reports one: a /clear then must not restart the agent or drop the user's own --model / -m.
    const originWithoutModel = { terminalId: "hc:t1" };
    const nativeCfg = { ...BASE_CONFIG, model: NATIVE_DEFAULT_MODEL };
    for (const [launchArgs, argv] of [
      [claudeLaunchArgs, ["claude"]],
      [claudeLaunchArgs, ["claude", "--model", "opus"]],
      [claudeLaunchArgs, ["claude", "--model=opus"]],
      [codexLaunchArgs, ["codex", "-m", "gpt-5.4"]],
      [codexLaunchArgs, ["node", "/usr/local/lib/node_modules/@openai/codex/bin/codex.js", "-m", "gpt-5.4"]],
      [claudeLaunchArgs, undefined],
      [claudeLaunchArgs, null],
    ] as const) {
      expect(
        isLaunchConfigUnchangedForInProcessReset(launchArgs, nativeCfg, originWithoutModel, argv),
        JSON.stringify(argv),
      ).toBe(true);
      const plan = planInPaneResetConfig(launchArgs, nativeCfg, originWithoutModel, argv);
      expect(plan.clearArgv, JSON.stringify(argv)).toEqual({ model: false, thinking: false, mode: false });
    }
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

    // Origin without thinkingOption: a value with no launch flag is not a change, whatever the argv says.
    const noThinkingOrigin = { terminalId: "hc:t1" };
    const offCfg = { ...BASE_CONFIG, thinkingOption: "off" };
    for (const argv of [["claude", "--effort", "high"], ["claude", "--effort=high"], ["claude"], undefined]) {
      expect(
        isLaunchConfigUnchangedForInProcessReset(claudeLaunchArgs, offCfg, noThinkingOrigin, argv),
        JSON.stringify(argv),
      ).toBe(true);
    }
    // ...while one with a flag is checked against the flags the agent was started with.
    const highCfg = { ...BASE_CONFIG, thinkingOption: "high" };
    expect(
      isLaunchConfigUnchangedForInProcessReset(claudeLaunchArgs, highCfg, noThinkingOrigin, ["claude", "--effort", "high"]),
    ).toBe(true);
    expect(
      isLaunchConfigUnchangedForInProcessReset(claudeLaunchArgs, highCfg, noThinkingOrigin, ["claude", "--effort", "low"]),
    ).toBe(false);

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

  it("treats carried-over native-default as keep-origin when nativeDefaultSelectable is false across all adapters (#438)", () => {
    for (const [label, launchArgsFn, originModel, argv] of [
      ["agy", agyLaunchArgs, "gemini-4-neon", ["agy", "--model", "gemini-4-neon", "--effort", "high"]],
      ["claude", claudeLaunchArgs, "claude-opus-4-6", ["claude", "--model", "opus", "--effort", "high"]],
      ["codex", codexLaunchArgs, "gpt-5.4", ["codex", "-m", "gpt-5.4", "-c", "model_reasoning_effort=high"]],
      ["pi", piLaunchArgs, "anthropic/claude-sonnet-4-5", ["pi", "--model", "anthropic/claude-sonnet-4-5", "--thinking", "high"]],
    ] as const) {
      const origin = { terminalId: "hc:t1", model: originModel, thinkingOption: "high" };
      const cfg = { ...BASE_CONFIG, model: NATIVE_DEFAULT_MODEL, thinkingOption: "high" };
      expect(
        isLaunchConfigUnchangedForInProcessReset(launchArgsFn, cfg, origin, argv, { nativeDefaultSelectable: false }),
        `${label}: unchanged with nativeDefaultSelectable=false`,
      ).toBe(true);

      const plan = planInPaneResetConfig(launchArgsFn, cfg, origin, argv, { nativeDefaultSelectable: false });
      expect(plan.unchanged, label).toBe(true);
      expect(plan.canUseLiveConfigure, label).toBe(true);
      expect(plan.clearArgv, label).toEqual({ model: false, thinking: false, mode: false });
      expect(plan.stage2Config.model, label).toBeUndefined();

      // Changing thinking while model is carried-over native-default still allows live configure and never strips --model.
      const thinkingChanged = planInPaneResetConfig(
        launchArgsFn,
        { ...BASE_CONFIG, model: NATIVE_DEFAULT_MODEL, thinkingOption: "xhigh" },
        origin,
        argv,
        { nativeDefaultSelectable: false },
      );
      expect(thinkingChanged.unchanged, `${label}: thinking changed`).toBe(false);
      expect(thinkingChanged.canUseLiveConfigure, `${label}: live configure`).toBe(true);
      expect(thinkingChanged.configureChanges, `${label}: configureChanges`).toEqual({ thinkingLevel: "xhigh" });
      expect(thinkingChanged.clearArgv, `${label}: clearArgv`).toEqual({ model: false, thinking: false, mode: false });
      expect(thinkingChanged.stage2Config.model, `${label}: stage2 model`).toBeUndefined();

      // With nativeDefaultSelectable=true (default, e.g. Claude without configuredModel), explicit switch still clears --model.
      const selectablePlan = planInPaneResetConfig(launchArgsFn, cfg, origin, argv, { nativeDefaultSelectable: true });
      expect(selectablePlan.unchanged, `${label}: selectable`).toBe(false);
      expect(selectablePlan.canUseLiveConfigure, `${label}: selectable live configure`).toBe(false);
      expect(selectablePlan.clearArgv, `${label}: selectable clearArgv`).toEqual({ model: true, thinking: false, mode: false });
    }
  });
});

describe("planInPaneResetConfig", () => {
  it("clears a launch flag on restart only when the replacement explicitly leaves an origin value that had one", () => {
    const toDefault = planInPaneResetConfig(
      claudeLaunchArgs,
      { ...BASE_CONFIG, model: NATIVE_DEFAULT_MODEL, thinkingOption: "off" },
      { terminalId: "hc:t1", model: "opus", thinkingOption: "high" },
      ["claude", "--model", "opus", "--effort", "high"],
    );
    expect(toDefault.unchanged).toBe(false);
    expect(toDefault.clearArgv).toEqual({ model: true, thinking: true, mode: false });

    const modelOnly = planInPaneResetConfig(
      codexLaunchArgs,
      { ...BASE_CONFIG, model: NATIVE_DEFAULT_MODEL, thinkingOption: "high" },
      { terminalId: "hc:c1", model: "gpt-5.4", thinkingOption: "high" },
      ["codex", "-m", "gpt-5.4", "-c", "model_reasoning_effort=high"],
    );
    expect(modelOnly.clearArgv).toEqual({ model: true, thinking: false, mode: false });

    // Switching between two explicit values overrides the flag instead of clearing it.
    const toOther = planInPaneResetConfig(
      claudeLaunchArgs,
      { ...BASE_CONFIG, model: "sonnet" },
      { terminalId: "hc:t1", model: "opus" },
      ["claude", "--model", "opus"],
    );
    expect(toOther.unchanged).toBe(false);
    expect(toOther.clearArgv).toEqual({ model: false, thinking: false, mode: false });

    // Unspecified config clears nothing.
    expect(
      planInPaneResetConfig(claudeLaunchArgs, BASE_CONFIG, { terminalId: "hc:t1", model: "opus" }, ["claude"]).clearArgv,
    ).toEqual({ model: false, thinking: false, mode: false });
  });

  it("drops the cleared model/thinking flags per agent in stripSessionArgsFromArgv", () => {
    expect(
      stripSessionArgsFromArgv(
        "claude",
        ["claude", "--dangerously-skip-permissions", "--model", "opus", "--effort=high", "--", "--model", "keep"],
        [],
        { model: true, thinking: true },
      ),
    ).toEqual(["--dangerously-skip-permissions", "--", "--model", "keep"]);
    expect(
      stripSessionArgsFromArgv(
        "codex",
        ["codex", "--full-auto", "-m", "gpt-5.4", "-c", "model_reasoning_effort=high"],
        [],
        { model: true },
      ),
    ).toEqual(["--full-auto", "-c", "model_reasoning_effort=high"]);
    expect(
      stripSessionArgsFromArgv("codex", ["codex", "-m", "gpt-5.4", "-c", "model_reasoning_effort=high"], [], {
        thinking: true,
      }),
    ).toEqual(["-m", "gpt-5.4"]);
    expect(
      stripSessionArgsFromArgv("pi", ["pi", "--model", "a/b", "--thinking", "high"], [], { model: true, thinking: true }),
    ).toEqual([]);
    // Without `clear`, the flags stay.
    expect(stripSessionArgsFromArgv("claude", ["claude", "--model", "opus", "--effort", "high"])).toEqual([
      "--model",
      "opus",
      "--effort",
      "high",
    ]);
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

  it("isolates model/thinking from mode flags in planFields (including Codex boolean --approve-for-me) and requires restart on mode change", () => {
    // Codex with boolean `--approve-for-me` + matching model/thinking stays Stage 1 unchanged even without origin fields.
    const codexSame = planInPaneResetConfig(
      codexLaunchArgs,
      { ...BASE_CONFIG, model: "gpt-5.4", thinkingOption: "high", mode: "auto-review" },
      { terminalId: "hc:c1" },
      ["codex", "--no-daemon", "--model", "gpt-5.4", "-c", "model_reasoning_effort=high", "--approve-for-me"],
    );
    expect(codexSame.unchanged).toBe(true);
    expect(codexSame.canUseLiveConfigure).toBe(true);

    // Changing permission mode must disable live configure and trigger Stage 2 restart.
    const codexDowngrade = planInPaneResetConfig(
      codexLaunchArgs,
      { ...BASE_CONFIG, model: "gpt-5.4", mode: "read-only" },
      { terminalId: "hc:c1", model: "gpt-5.4", mode: "full-access" },
      ["codex", "--no-daemon", "--model", "gpt-5.4", "-a", "never", "-s", "danger-full-access"],
    );
    expect(codexDowngrade.unchanged).toBe(false);
    expect(codexDowngrade.canUseLiveConfigure).toBe(false);

    const claudeSame = planInPaneResetConfig(
      claudeLaunchArgs,
      { ...BASE_CONFIG, model: "sonnet", mode: "plan" },
      { terminalId: "hc:t1" },
      ["claude", "--model", "sonnet", "--permission-mode", "plan"],
    );
    expect(claudeSame.unchanged).toBe(true);

    const claudeChanged = planInPaneResetConfig(
      claudeLaunchArgs,
      { ...BASE_CONFIG, model: "sonnet", mode: "default" },
      { terminalId: "hc:t1", model: "sonnet", mode: "bypassPermissions" },
      ["claude", "--model", "sonnet", "--permission-mode", "bypassPermissions"],
    );
    expect(claudeChanged.unchanged).toBe(false);
    expect(claudeChanged.canUseLiveConfigure).toBe(false);

    const agySame = planInPaneResetConfig(
      agyLaunchArgs,
      { ...BASE_CONFIG, model: "gemini-4-neon", mode: "full-access" },
      { terminalId: "hc:t1" },
      ["agy", "--model", "gemini-4-neon", "--dangerously-skip-permissions"],
    );
    expect(agySame.unchanged).toBe(true);

    const agyDowngrade = planInPaneResetConfig(
      agyLaunchArgs,
      { ...BASE_CONFIG, model: "gemini-4-neon", mode: "plan" },
      { terminalId: "hc:t1", model: "gemini-4-neon", mode: "full-access" },
      ["agy", "--model", "gemini-4-neon", "--dangerously-skip-permissions"],
    );
    expect(agyDowngrade.unchanged).toBe(false);
    expect(agyDowngrade.canUseLiveConfigure).toBe(false);
  });

  it("strips old Claude, Codex, and Antigravity permission/bypass flags in stripSessionArgsFromArgv when mode is overridden, never leaking bypass", () => {
    // Claude downgrade from bypass flags to default must strip all old bypass/permission-mode flags.
    expect(
      stripSessionArgsFromArgv(
        "claude",
        [
          "claude",
          "--dangerously-skip-permissions",
          "--allow-dangerously-skip-permissions",
          "--permission-mode",
          "bypassPermissions",
          "--permission-mode=auto",
          "--verbose",
        ],
        ["--permission-mode", "default"],
      ),
    ).toEqual(["--verbose", "--permission-mode", "default"]);

    // Codex downgrade from bypass/yolo/full-auto/config overrides to read-only must strip all old mode flags.
    expect(
      stripSessionArgsFromArgv(
        "codex",
        [
          "codex",
          "--no-daemon",
          "--dangerously-bypass-approvals-and-sandbox",
          "--yolo",
          "--full-auto",
          "--approve-for-me",
          "-a",
          "never",
          "-s",
          "danger-full-access",
          "--ask-for-approval=never",
          "--sandbox=danger-full-access",
          "-c",
          "approval_policy=never",
          "-c",
          "sandbox_mode=danger-full-access",
          "--config=approvals_reviewer=user",
          "--profile",
          "work",
        ],
        ["-a", "on-request", "-s", "read-only"],
      ),
    ).toEqual(["--no-daemon", "--profile", "work", "-a", "on-request", "-s", "read-only"]);

    // Codex switching to boolean `--approve-for-me` also strips prior `-a`/`-s`/bypass flags.
    expect(
      stripSessionArgsFromArgv(
        "codex",
        ["codex", "--no-daemon", "-a", "never", "-s", "danger-full-access"],
        ["--approve-for-me"],
      ),
    ).toEqual(["--no-daemon", "--approve-for-me"]);

    // Antigravity downgrade from bypass/mode flags to plan or clear must strip all old mode/bypass flags.
    expect(
      stripSessionArgsFromArgv(
        "agy",
        ["agy", "--dangerously-skip-permissions", "--mode", "auto", "--mode=accept-edits", "--sandbox"],
        ["--mode", "plan"],
      ),
    ).toEqual(["--sandbox", "--mode", "plan"]);
    expect(
      stripSessionArgsFromArgv("agy", ["agy", "--mode", "plan", "--sandbox"], ["--dangerously-skip-permissions"]),
    ).toEqual(["--sandbox", "--dangerously-skip-permissions"]);

    // Explicit `clear: { mode: true }` drops mode flags even with empty configArgs.
    expect(
      stripSessionArgsFromArgv("claude", ["claude", "--dangerously-skip-permissions", "--verbose"], [], { mode: true }),
    ).toEqual(["--verbose"]);
    expect(
      stripSessionArgsFromArgv("codex", ["codex", "--no-daemon", "--approve-for-me", "--yolo"], [], { mode: true }),
    ).toEqual(["--no-daemon"]);
    expect(
      stripSessionArgsFromArgv("agy", ["agy", "--dangerously-skip-permissions", "--mode", "plan", "--sandbox"], [], {
        mode: true,
      }),
    ).toEqual(["--sandbox"]);
  });

  it("computes syncChanges preserving origin when config keeps it, never leaks native-default, and filters by companion capabilities", () => {
    const origin = { terminalId: "hc:p1", model: "anthropic/claude-fable-5", thinkingOption: "high" };

    // Matching origin + config -> keeps both in syncChanges.
    expect(
      planInPaneResetConfig(
        piLaunchArgs,
        { ...BASE_CONFIG, model: "anthropic/claude-fable-5", thinkingOption: "high" },
        origin,
        ["pi"],
      ).syncChanges,
    ).toEqual({ model: "anthropic/claude-fable-5", thinkingLevel: "high" });

    // Omitted draft config or carried-over non-selectable native-default -> preserves origin in syncChanges.
    expect(planInPaneResetConfig(piLaunchArgs, BASE_CONFIG, origin, ["pi"]).syncChanges).toEqual({
      model: "anthropic/claude-fable-5",
      thinkingLevel: "high",
    });
    expect(
      planInPaneResetConfig(
        piLaunchArgs,
        { ...BASE_CONFIG, model: NATIVE_DEFAULT_MODEL },
        origin,
        ["pi"],
        { nativeDefaultSelectable: false },
      ).syncChanges,
    ).toEqual({ model: "anthropic/claude-fable-5", thinkingLevel: "high" });
    expect(
      planInPaneResetConfig(
        piLaunchArgs,
        { ...BASE_CONFIG, model: NATIVE_DEFAULT_MODEL, thinkingOption: "xhigh" },
        origin,
        ["pi"],
        { nativeDefaultSelectable: false },
      ).syncChanges,
    ).toEqual({ model: "anthropic/claude-fable-5", thinkingLevel: "xhigh" });

    // Explicit switch to selectable native-default never puts native-default or origin.model into syncChanges.
    expect(
      planInPaneResetConfig(
        piLaunchArgs,
        { ...BASE_CONFIG, model: NATIVE_DEFAULT_MODEL },
        origin,
        ["pi"],
        { nativeDefaultSelectable: true },
      ).syncChanges,
    ).toBeNull();

    // Switching to a different model without thinkingOption does not force origin.thinkingOption onto the new model.
    expect(
      planInPaneResetConfig(
        piLaunchArgs,
        { ...BASE_CONFIG, model: "openai/gpt-5.4" },
        origin,
        ["pi"],
      ).syncChanges,
    ).toEqual({ model: "openai/gpt-5.4" });

    // filterCompanionSyncChanges gates on transport === "companion" and per-field caps, and drops native-default.
    const full = { model: "anthropic/claude-fable-5", thinkingLevel: "high" };
    expect(filterCompanionSyncChanges(full, { model: true, thinking: true, transport: "companion" })).toEqual(full);
    expect(filterCompanionSyncChanges(full, { model: true, thinking: false, transport: "companion" })).toEqual({
      model: "anthropic/claude-fable-5",
    });
    expect(filterCompanionSyncChanges(full, { model: false, thinking: true, transport: "companion" })).toEqual({
      thinkingLevel: "high",
    });
    expect(filterCompanionSyncChanges(full, { model: true, thinking: false, transport: "tui-slash" })).toBeNull();
    expect(filterCompanionSyncChanges(full, { model: false, thinking: false, transport: null })).toBeNull();
    expect(
      filterCompanionSyncChanges(
        { model: NATIVE_DEFAULT_MODEL, thinkingLevel: "medium" },
        { model: true, thinking: true, transport: "companion" },
      ),
    ).toEqual({ thinkingLevel: "medium" });
  });

  it("canStage1TuiSlashConfigure allows guarded model-only draft changes and requires Stage 2 for non-default thinking, mode, native-default, or unguarded panes", () => {
    const caps = { model: true, thinking: false, transport: "tui-slash" as const };
    const guardedPane = { closePane: true, processIdentity: { local: true, remote: false }, guardedWrite: "best-effort" as const, terminalAttach: true, ansiScreenRead: true };
    const unguardedPane = { ...guardedPane, guardedWrite: "none" as const };
    const catalogModels = [
      { id: "gpt-5.6-luna", label: "GPT-5.6-Luna", thinkingLevels: ["low", "medium", "high"], defaultThinkingLevel: "low" },
      { id: "gpt-6-luna", label: "GPT-6-Luna", thinkingLevels: ["low", "medium", "high"], defaultThinkingLevel: "medium" },
    ];
    const origin = { terminalId: "tmux:%1", model: "gpt-5.6-luna", thinkingOption: "low" };

    // Model-only change with omitted thinking or matching default thinking -> allowed in Stage 1.
    const modelOnly = planInPaneResetConfig(codexLaunchArgs, { ...BASE_CONFIG, model: "gpt-6-luna" }, origin, ["codex"]);
    expect(canStage1TuiSlashConfigure({ plan: modelOnly, caps, paneCaps: guardedPane, catalogModels })).toBe(true);
    expect(canStage1TuiSlashConfigure({ plan: modelOnly, caps, paneCaps: guardedPane, catalogModels, requestedThinking: "medium" })).toBe(true);

    // Non-default thinking request -> Stage 2 restart so `-c model_reasoning_effort=high` applies.
    const withHighThinking = planInPaneResetConfig(
      codexLaunchArgs,
      { ...BASE_CONFIG, model: "gpt-6-luna", thinkingOption: "high" },
      origin,
      ["codex"],
    );
    expect(
      canStage1TuiSlashConfigure({ plan: withHighThinking, caps, paneCaps: guardedPane, catalogModels, requestedThinking: "high" }),
    ).toBe(false);

    // Same-model thinking-only change (even when target equals defaultThinkingLevel) -> Stage 2 restart so effort actually changes.
    const sameModelThinkingOnly = planInPaneResetConfig(
      codexLaunchArgs,
      { ...BASE_CONFIG, model: "gpt-6-luna", thinkingOption: "medium" },
      { terminalId: "tmux:%1", model: "gpt-6-luna", thinkingOption: "high" },
      ["codex", "--model", "gpt-6-luna", "-c", "model_reasoning_effort=high"],
    );
    expect(
      canStage1TuiSlashConfigure({
        plan: sameModelThinkingOnly,
        caps,
        paneCaps: guardedPane,
        catalogModels,
        requestedThinking: "medium",
      }),
    ).toBe(false);

    // Missing/empty catalog -> refused (Stage 2 restart) because post-/new `/model` requires a verified catalog entry.
    expect(canStage1TuiSlashConfigure({ plan: modelOnly, caps, paneCaps: guardedPane, catalogModels: undefined })).toBe(false);
    expect(canStage1TuiSlashConfigure({ plan: modelOnly, caps, paneCaps: guardedPane, catalogModels: null })).toBe(false);
    expect(canStage1TuiSlashConfigure({ plan: modelOnly, caps, paneCaps: guardedPane, catalogModels: [] })).toBe(false);

    // Unguarded backend, unknown model, mode change, or selectable native-default -> refused (Stage 2).
    expect(canStage1TuiSlashConfigure({ plan: modelOnly, caps, paneCaps: unguardedPane, catalogModels })).toBe(false);
    const unknownModel = planInPaneResetConfig(codexLaunchArgs, { ...BASE_CONFIG, model: "unknown-model" }, origin, ["codex"]);
    expect(canStage1TuiSlashConfigure({ plan: unknownModel, caps, paneCaps: guardedPane, catalogModels })).toBe(false);
    const modeChanged = planInPaneResetConfig(
      codexLaunchArgs,
      { ...BASE_CONFIG, model: "gpt-6-luna", mode: "read-only" },
      { ...origin, mode: "full-access" },
      ["codex"],
    );
    expect(canStage1TuiSlashConfigure({ plan: modeChanged, caps, paneCaps: guardedPane, catalogModels })).toBe(false);
    const toDefault = planInPaneResetConfig(
      codexLaunchArgs,
      { ...BASE_CONFIG, model: NATIVE_DEFAULT_MODEL },
      origin,
      ["codex"],
      { nativeDefaultSelectable: true },
    );
    expect(canStage1TuiSlashConfigure({ plan: toDefault, caps, paneCaps: guardedPane, catalogModels })).toBe(false);
  });

  it("treats auto-populated catalog default thinking as unchanged only when origin lacks thinking and leaderArgv has no thinking flag (#476)", () => {
    const cases = [
      {
        label: "claude",
        agentKind: "claude",
        launchArgs: claudeLaunchArgs,
        model: "claude-sonnet-4-5",
        defaultThinking: "high",
        nonDefaultThinking: "low",
        bareArgv: ["node", "/bin/claude"],
        pinnedArgv: ["claude", "--effort", "low"],
      },
      {
        label: "codex",
        agentKind: "codex",
        launchArgs: codexLaunchArgs,
        model: "gpt-5.4-codex",
        defaultThinking: "medium",
        nonDefaultThinking: "high",
        bareArgv: ["codex"],
        pinnedArgv: ["codex", "--config", "model_reasoning_effort=low"],
      },
      {
        label: "pi",
        agentKind: "pi",
        launchArgs: piLaunchArgs,
        model: "anthropic/claude-sonnet-4-5",
        defaultThinking: "high",
        nonDefaultThinking: "low",
        bareArgv: ["pi"],
        pinnedArgv: ["pi", "--thinking", "low"],
      },
      {
        label: "agy",
        agentKind: "agy",
        launchArgs: agyLaunchArgs,
        model: "gemini-pro",
        defaultThinking: "high",
        nonDefaultThinking: "low",
        bareArgv: ["agy"],
        pinnedArgv: ["agy", "--effort", "low"],
      },
    ] as const;

    for (const c of cases) {
      const catalogModels = [
        {
          id: c.model,
          label: c.model,
          thinkingLevels: ["low", "medium", "high"],
          defaultThinkingLevel: c.defaultThinking,
        },
      ];
      const origin = { terminalId: "tmux:%1", model: c.model };
      const planOpts = { catalogModels, agentKind: c.agentKind, nativeDefaultSelectable: false };

      // Auto-populated catalog default thinking (case-insensitive) on a bare argv with no origin thinking -> unchanged.
      const unchangedPlan = planInPaneResetConfig(
        c.launchArgs,
        { ...BASE_CONFIG, model: c.model, thinkingOption: c.defaultThinking.toUpperCase() },
        origin,
        c.bareArgv,
        planOpts,
      );
      expect(unchangedPlan.unchanged, `${c.label}: catalog default unchanged`).toBe(true);
      expect(unchangedPlan.fieldUnchanged, `${c.label}: fieldUnchanged`).toEqual({
        model: true,
        thinking: true,
        mode: true,
      });
      // Companion sync (Pi) still receives the requested thinking level.
      expect(unchangedPlan.syncChanges?.thinkingLevel, `${c.label}: syncChanges`).toBe(c.defaultThinking.toUpperCase());

      // Explicit non-default thinking in draft -> changed (still restarts).
      const nonDefaultPlan = planInPaneResetConfig(
        c.launchArgs,
        { ...BASE_CONFIG, model: c.model, thinkingOption: c.nonDefaultThinking },
        origin,
        c.bareArgv,
        planOpts,
      );
      expect(nonDefaultPlan.unchanged, `${c.label}: non-default thinking restarts`).toBe(false);
      expect(nonDefaultPlan.fieldUnchanged.thinking, `${c.label}: non-default thinking field`).toBe(false);

      // Running process started with an explicit thinking flag -> changed (still restarts).
      const pinnedArgvPlan = planInPaneResetConfig(
        c.launchArgs,
        { ...BASE_CONFIG, model: c.model, thinkingOption: c.defaultThinking },
        origin,
        c.pinnedArgv,
        planOpts,
      );
      expect(pinnedArgvPlan.unchanged, `${c.label}: explicit argv thinking flag restarts`).toBe(false);

      // Unknown/missing leaderArgv -> fails closed (changed).
      for (const unknownArgv of [undefined, null, [] as string[]]) {
        const unknownPlan = planInPaneResetConfig(
          c.launchArgs,
          { ...BASE_CONFIG, model: c.model, thinkingOption: c.defaultThinking },
          origin,
          unknownArgv,
          planOpts,
        );
        expect(unknownPlan.unchanged, `${c.label}: unknown argv ${JSON.stringify(unknownArgv)} fails closed`).toBe(false);
      }

      // Origin already had an explicit different thinkingOption -> changed even when requesting catalog default.
      const explicitOriginPlan = planInPaneResetConfig(
        c.launchArgs,
        { ...BASE_CONFIG, model: c.model, thinkingOption: c.defaultThinking },
        { ...origin, thinkingOption: c.nonDefaultThinking },
        c.bareArgv,
        planOpts,
      );
      expect(explicitOriginPlan.unchanged, `${c.label}: explicit origin thinking differs`).toBe(false);

      // Model changed -> unchanged stays false.
      const modelChangedPlan = planInPaneResetConfig(
        c.launchArgs,
        { ...BASE_CONFIG, model: "other-model", thinkingOption: c.defaultThinking },
        origin,
        c.bareArgv,
        planOpts,
      );
      expect(modelChangedPlan.unchanged, `${c.label}: model changed`).toBe(false);
      expect(modelChangedPlan.fieldUnchanged.model, `${c.label}: model field changed`).toBe(false);
    }

    // Carried-over non-selectable `native-default` resolves effective model from origin.model.
    const claudeCatalog = [
      { id: "claude-sonnet-4-5", label: "claude-sonnet-4-5", thinkingLevels: ["low", "high"], defaultThinkingLevel: "high" },
    ];
    expect(
      planInPaneResetConfig(
        claudeLaunchArgs,
        { ...BASE_CONFIG, model: NATIVE_DEFAULT_MODEL, thinkingOption: "high" },
        { terminalId: "tmux:%1", model: "claude-sonnet-4-5" },
        ["claude"],
        { catalogModels: claudeCatalog, agentKind: "claude", nativeDefaultSelectable: false },
      ).unchanged,
    ).toBe(true);
  });
});

describe("normalizeResetInputs: a carried-over model that cannot be asked for", () => {
  const catalog = buildClaudeCatalog({ configuredModel: "sonnet" }).models;
  const origin = { terminalId: "tmux:%1", model: "acme-large-v2", thinkingOption: "high" };
  const normalize = (model: string | undefined, adapter = claudeAdapter, models = catalog) =>
    normalizeResetInputs(adapter, { ...BASE_CONFIG, ...(model ? { model } : {}) }, origin, models);

  it("is taken out of the draft and the origin, so no restart flag and no post-reset sync names it", () => {
    const inputs = normalize("acme-large-v2");
    expect(inputs.omittedModel).toBe("acme-large-v2");
    const plan = planInPaneResetConfig(claudeLaunchArgs, inputs.config, inputs.origin, ["claude", "--model", "sonnet"]);
    expect(plan.stage2Config.model).toBeUndefined();
    expect(plan.clearArgv.model).toBe(false);
    expect(plan.syncChanges).not.toHaveProperty("model");
  });

  it("is taken out of the origin when the draft names no model, with nothing to tell", () => {
    const inputs = normalize(undefined);
    expect(inputs.origin.model).toBeUndefined();
    expect(inputs).not.toHaveProperty("omittedModel");
  });

  it("is handled the same for an adapter that normalizes model ids", () => {
    const inputs = normalize("acme-large-v2", { ...claudeAdapter, normalizeModelConfig: (selection) => ({ model: selection.model ?? undefined }) });
    expect(inputs.config.model).toBeUndefined();
    expect(inputs.origin.model).toBeUndefined();
  });

  it("leaves another pick, a catalog entry and an adapter without the rule as they are", () => {
    for (const inputs of [
      normalize("opus"),
      normalize("acme-large-v2", claudeAdapter, buildClaudeCatalog({ configuredModel: "acme-large-v2" }).models),
      normalize("acme-large-v2", { ...claudeAdapter, canRequestModel: undefined }),
    ]) {
      expect(inputs.origin.model).toBe("acme-large-v2");
      expect(inputs.config.model).toBeDefined();
      expect(inputs).not.toHaveProperty("omittedModel");
    }
  });
});
