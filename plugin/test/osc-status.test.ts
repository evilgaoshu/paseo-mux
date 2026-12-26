import { describe, expect, it } from "vitest";
import {
  classifyBareErrorScreen,
  classifyOscStatus,
  isBareErrorReport,
} from "../server/backend/osc-status.js";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { loadStaticTuiFixture } from "./support/tui-replay.js";

describe("classifyOscStatus", () => {
  it("classifies every OSC 7501 state consistently and never blindly maps error to idle", () => {
    expect(classifyOscStatus(null)).toEqual({ status: "unknown", rule: "osc_absent" });
    expect(classifyOscStatus(undefined)).toEqual({ status: "unknown", rule: "osc_absent" });
    expect(classifyOscStatus({ state: "" })).toEqual({ status: "unknown", rule: "osc_absent" });
    expect(classifyOscStatus({ state: "idle" })).toEqual({ status: "idle", rule: "osc_idle" });
    expect(classifyOscStatus({ state: "working", msg: "Running tests" })).toEqual({
      status: "working",
      rule: "osc_working",
    });
    expect(classifyOscStatus({ state: "working", msg: "2 shells still running" })).toEqual({
      status: "idle",
      rule: "osc_working_shells_only",
    });
    expect(classifyOscStatus({ state: "blocked", kind: "permission" })).toEqual({
      status: "blocked",
      rule: "osc_blocked",
    });
    expect(classifyOscStatus({ state: "done" })).toEqual({ status: "done", rule: "osc_done" });
    expect(classifyOscStatus({ state: "error", kind: "auth" })).toEqual({
      status: "blocked",
      rule: "osc_error_with_kind_blocked",
    });
    expect(classifyOscStatus({ state: "error", msg: "429 TPM exceeded" })).toEqual({
      status: "unknown",
      rule: "osc_error_unknown",
    });
    expect(classifyOscStatus({ state: "error" })).toEqual({
      status: "unknown",
      rule: "osc_error_unknown",
    });
    expect(classifyOscStatus({ state: "unrecognised" })).toEqual({
      status: "unknown",
      rule: "osc_unknown",
    });
  });

  it("identifies bare OSC 7501 error reports (no kind)", () => {
    expect(isBareErrorReport({ state: "error" })).toBe(true);
    expect(isBareErrorReport({ state: "ERROR", kind: "  ", msg: "429 rate limit" })).toBe(true);
    expect(isBareErrorReport({ state: "error", kind: "auth" })).toBe(false);
    expect(isBareErrorReport({ state: "blocked" })).toBe(false);
    expect(isBareErrorReport({ state: "idle" })).toBe(false);
    expect(isBareErrorReport(null)).toBe(false);
  });
});

describe("classifyBareErrorScreen", () => {
  it("recognizes real idle prompt captures across Pi, Claude, Codex, and Agy", () => {
    const piIdle = stripAnsi(loadStaticTuiFixture("pi", "idle").screen);
    const claudeIdle = stripAnsi(loadStaticTuiFixture("claude", "idle").screen);
    const codexIdle = stripAnsi(loadStaticTuiFixture("codex", "idle").screen);
    const agyIdle = stripAnsi(loadStaticTuiFixture("agy", "idle-ansi").screen);

    expect(classifyBareErrorScreen("pi", piIdle)).toBe("idle");
    expect(classifyBareErrorScreen("claude", claudeIdle)).toBe("idle");
    expect(classifyBareErrorScreen("codex", codexIdle)).toBe("idle");
    expect(classifyBareErrorScreen("agy", agyIdle)).toBe("idle");
  });

  it("recovers Pi after a 429 TPM error banner and scrollback retry spinner above an idle prompt (empty or draft)", () => {
    const rule = "─".repeat(80);
    const piAfter429 = [
      "⠋ Retrying (3/3) in 8s...",
      "Error: 429 Too Many Requests: TPM limit exceeded after 3 retries",
      "",
      rule,
      "",
      rule,
      "/Users/yue/Repo/paseo-mux (main)",
      "↑12.3k ↓450 $0.050 (sub) 15.2%/200k (auto)                       claude-sonnet-4 • high",
    ].join("\n");
    expect(classifyBareErrorScreen("pi", piAfter429)).toBe("idle");

    const piAfter429WithDraft = [
      "Error: 429 Too Many Requests: TPM limit exceeded",
      rule,
      "try again with shorter prompt",
      rule,
      "/Users/yue/Repo/paseo-mux (main)",
      "$0.050 (sub) 15.2%/200k (auto)                                   claude-sonnet-4 • high",
    ].join("\n");
    expect(classifyBareErrorScreen("pi", piAfter429WithDraft)).toBe("idle");
  });

  it("classifies active working screens, blocking dialogs, open panels, and unrecognised/blank screens safely", () => {
    const piWorking = stripAnsi(loadStaticTuiFixture("pi", "working-hc").screen);
    const piWorkingDraft = stripAnsi(loadStaticTuiFixture("pi", "working-draft-hc").screen);
    const piTrust = stripAnsi(loadStaticTuiFixture("pi", "trust-prompt").screen);
    const piModelPanel = stripAnsi(loadStaticTuiFixture("pi", "slash-model-1.5s").screen);
    const agyLogin = stripAnsi(loadStaticTuiFixture("agy", "login-prompt").screen);
    const codexWorking = stripAnsi(loadStaticTuiFixture("codex", "working").screen);
    const claudeWorking = stripAnsi(loadStaticTuiFixture("claude", "working").screen);
    const claudeScrolledWorking = stripAnsi(loadStaticTuiFixture("claude", "composer-scrolled-working").screen);
    const agyWorking = stripAnsi(loadStaticTuiFixture("agy", "working").screen);
    const agySlashPopup = stripAnsi(loadStaticTuiFixture("agy", "slash-popup-ansi").screen);
    const claudeSlashModel = stripAnsi(loadStaticTuiFixture("claude", "slash-model").screen);
    const codexSlashModel = stripAnsi(loadStaticTuiFixture("codex", "slash-model").screen);

    expect(classifyBareErrorScreen("pi", piWorking)).toBe("working");
    expect(classifyBareErrorScreen("pi", piWorkingDraft)).toBe("working");
    expect(classifyBareErrorScreen("codex", codexWorking)).toBe("working");
    expect(classifyBareErrorScreen("claude", claudeWorking)).toBe("working");
    expect(classifyBareErrorScreen("claude", claudeScrolledWorking)).toBe("working");
    expect(classifyBareErrorScreen("agy", agyWorking)).toBe("working");
    expect(classifyBareErrorScreen("pi", piTrust)).toBe("blocked");
    expect(classifyBareErrorScreen("agy", agyLogin)).toBe("blocked");
    // Open panels, slash popups, and unrecognised / blank screens fail closed to "unknown" (never "idle").
    expect(classifyBareErrorScreen("pi", piModelPanel)).toBe("unknown");
    expect(classifyBareErrorScreen("agy", agySlashPopup)).toBe("unknown");
    expect(classifyBareErrorScreen("claude", claudeSlashModel)).toBe("unknown");
    expect(classifyBareErrorScreen("codex", codexSlashModel)).toBe("unknown");
    // Plain "esc to cancel" inside a two-rule box or composer footer also fails closed to "unknown".
    const rule = "─".repeat(60);
    expect(
      classifyBareErrorScreen(
        "pi",
        [rule, "Some modal", "Esc to cancel", rule, "/repo", "0.0%/128k (auto)"].join("\n"),
      ),
    ).toBe("unknown");
    expect(
      classifyBareErrorScreen(
        "claude",
        [rule, "❯ /co", rule, "> /config   Open settings", "? for shortcuts"].join("\n"),
      ),
    ).toBe("unknown");
    expect(classifyBareErrorScreen("pi", "")).toBe("unknown");
    expect(classifyBareErrorScreen("pi", "   \n  ")).toBe("unknown");
    expect(classifyBareErrorScreen("pi", "UnhandledPromiseRejection: 429\n    at fetch (node:internal)")).toBe("unknown");
  });
});
