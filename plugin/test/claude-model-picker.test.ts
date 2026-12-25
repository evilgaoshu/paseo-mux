import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  claudeModelIdFromDisplay, findClaudePickerRow, isClaudeModelSwitchConfirmation, lastClaudeModelNoticeOnScreen,
  parseClaudeModelNotice, parseClaudeModelPicker,
} from "../server/harness/claude/model-picker.js";
import { parseClaudeTranscript } from "../server/harness/claude/transcript.js";
import { observeClaudeBranch } from "../server/harness/claude/transcript-observation.js";

const fixture = (name: string): string =>
  readFileSync(new URL(`./fixtures/tui/claude/${name}.screen.txt`, import.meta.url), "utf8");
const PICKER = fixture("model-picker-session");

describe("Claude Code /model picker", () => {
  it("reads rows, current model, cursor and effort from real captures", () => {
    const picker = parseClaudeModelPicker(PICKER)!;
    expect(picker.rows.map((row) => [row.name, row.modelId, row.current])).toEqual([
      ["Default (recommended)", null, false],
      ["Opus", "claude-opus-5-5", false],
      ["Fable", "claude-fable-5-2", false],
      ["Sonnet", "claude-sonnet-5-5", true],
      ["Haiku", "claude-haiku-5-5", false],
    ]);
    expect([picker.cursor, picker.effort]).toEqual([3, "medium"]);
    expect(parseClaudeModelPicker(fixture("model-picker-session-down"))?.cursor).toBe(4);
    expect(parseClaudeModelPicker(fixture("slash-model"))?.rows).toHaveLength(5);
    expect(parseClaudeModelPicker(fixture("slash-model-narrow80"))?.rows).toHaveLength(5);
  });

  it("refuses a scrolled or cut-off list, a rebound or missing session-only key, and every other screen", () => {
    expect(parseClaudeModelPicker(fixture("model-picker-scrolled"))).toBeNull();
    expect(parseClaudeModelPicker(PICKER.replace("    5. Haiku ", "    ↓ 1 more\n            "))).toBeNull();
    expect(parseClaudeModelPicker(PICKER.replace("s to use this session only", "x to use this session only"))).toBeNull();
    expect(parseClaudeModelPicker(PICKER.replace("s to use this session only · ", ""))).toBeNull();
    expect(parseClaudeModelPicker(PICKER.replace("    2. Opus", "  ❯ 2. Opus"))).toBeNull();
    for (const name of ["idle", "model-switched-session", "model-switch-confirm", "approval-bash", "question-single-select"]) {
      expect(parseClaudeModelPicker(fixture(name)), name).toBeNull();
    }
  });

  it("matches a requested model to one row, and never to Default or another version", () => {
    const picker = parseClaudeModelPicker(PICKER)!;
    const row = (id: string) => picker.rows[findClaudePickerRow(picker, id)]?.name;
    expect(row("opus")).toBe("Opus");
    // These models have a native 1M window, so `[1m]` names the same model.
    expect(row("opus[1m]")).toBe("Opus");
    expect(row("claude-haiku-5-5")).toBe("Haiku");
    for (const id of ["claude-haiku-4-5", "claude-opus-5", "claude-sonnet-4-5-20250929", "opusplan", "my-proxy/model-x", "Default"]) {
      expect(row(id), id).toBeUndefined();
    }
    const other = parseClaudeModelPicker(
      PICKER.replace("Opus                   Opus 5.5 · For", "Opus 4.6 (1M context)  Newer version available · For")
        .replace("Haiku                  Haiku 5.5", "my-proxy/model-x       Custom model"),
    )!;
    expect(findClaudePickerRow(other, "claude-opus-4-6[1m]")).toBe(1);
    // 200k and 1M variants of an older model are different models.
    expect(findClaudePickerRow(other, "claude-opus-4-6")).toBe(-1);
    expect(findClaudePickerRow(other, "opus")).toBe(-1);
    expect(findClaudePickerRow(other, "my-proxy/model-x")).toBe(4);
  });

  it("recognises the confirmation and the notice, and never an old notice with output after it", () => {
    expect(isClaudeModelSwitchConfirmation(fixture("model-switch-confirm"))).toBe(true);
    for (const name of ["idle", "model-picker-session", "approval-bash", "trust-prompt"]) {
      expect(isClaudeModelSwitchConfirmation(fixture(name)), name).toBe(false);
    }
    expect(lastClaudeModelNoticeOnScreen(fixture("model-switched-session"))).toBe("claude-haiku-5-5");
    // Same capture, after a later prompt and reply.
    expect(lastClaudeModelNoticeOnScreen(fixture("model-switch-confirm"))).toBeNull();
    expect(lastClaudeModelNoticeOnScreen(fixture("idle"))).toBeNull();
  });

  it("maps printed names to model ids", () => {
    expect(claudeModelIdFromDisplay("Opus 5.5 (default)")).toBe("claude-opus-5-5");
    expect(claudeModelIdFromDisplay("Opus 4.6 (1M context)")).toBe("claude-opus-4-6[1m]");
    expect(claudeModelIdFromDisplay("Sonnet 5")).toBe("claude-sonnet-5");
    expect(claudeModelIdFromDisplay("my-proxy/model-x")).toBe("my-proxy/model-x");
    expect(claudeModelIdFromDisplay("Default (Opus 5.5)")).toBeNull();
    expect(parseClaudeModelNotice("Set model to `Haiku 5.5` for this session only with `max` effort")).toEqual({ modelId: "claude-haiku-5-5", effort: "max" });
    expect(parseClaudeModelNotice("Kept model as `Haiku 5.5`")).toBeNull();
  });

  it("follows a /model receipt in the transcript until the next reply, but not one a person typed", () => {
    const base = { sessionId: "s", version: "2.1.353", timestamp: "2026-12-25T06:45:58.970Z" };
    const receipt = "<local-command-stdout>Set model to `Haiku 5.5` for this session only</local-command-stdout>";
    const reply = (uuid: string, parentUuid: string | null, model: string) =>
      ({ ...base, type: "assistant", uuid, parentUuid, effort: "medium", message: { role: "assistant", id: uuid, model, stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] } });
    const observe = (rows: object[]) => observeClaudeBranch(parseClaudeTranscript(rows.map((row) => JSON.stringify(row))).branch);
    const first = reply("a1", null, "claude-sonnet-5-5");
    const asUser = { ...base, type: "user", uuid: "u2", parentUuid: "a1", rowSource: "local", message: { role: "user", content: receipt } };
    const asSystem = { ...base, type: "system", subtype: "local_command", uuid: "u2", parentUuid: "a1", content: receipt };
    for (const row of [asUser, asSystem]) {
      expect(observe([first, row])).toMatchObject({ model: "claude-haiku-5-5", thinkingLevel: "medium", turnState: "idle" });
    }
    expect(observe([first, asUser, reply("a3", "u2", "claude-opus-5-5")]).model).toBe("claude-opus-5-5");
    expect(observe([first, { ...asUser, origin: { kind: "human" } }]).model).toBe("claude-sonnet-5-5");
  });
});
