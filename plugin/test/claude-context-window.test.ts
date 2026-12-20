import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openClaudeTranscript, parseClaudeSnapshot } from "../server/harness/claude/adapter.js";
import { claudeEffectiveContextWindow, parseClaudeWindowSettings } from "../server/harness/claude/context-window.js";
import { claudeContextWindowMax } from "../server/harness/claude/model-window.js";
import { buildClaudeCatalog } from "../server/harness/claude/models.js";

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const OPUS = "claude-opus-5-5";
const CLI = "2.1.353";

function assistantLine(options: { uuid?: string; parentUuid?: string | null; model?: string; version?: string; input: number }): string {
  const { uuid = "a1", parentUuid = null, model = OPUS, version = CLI, input } = options;
  return JSON.stringify({
    type: "assistant",
    uuid,
    parentUuid,
    version,
    timestamp: "2026-12-19T10:00:00.000Z",
    message: {
      id: `msg-${uuid}`,
      model,
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 2, output_tokens: 900, cache_read_input_tokens: input - 2, cache_creation_input_tokens: 0 },
    },
  });
}

function windowFor(settings: Record<string, unknown>, overrides: { model?: string; usedTokens?: number; cliVersion?: string } = {}) {
  return claudeEffectiveContextWindow({ model: OPUS, cliVersion: CLI, settings: parseClaudeWindowSettings(settings), ...overrides });
}

describe("Claude context window (#489)", () => {
  it.each([
    ["claude-opus-5-5", 1_000_000],
    ["claude-opus-4-7", 1_000_000],
    ["claude-sonnet-5", 1_000_000],
    ["claude-haiku-5-5", 1_000_000],
    ["claude-fable-5-2", 1_000_000],
    ["us.anthropic.claude-opus-4-8-v1:0", 1_000_000],
    ["claude-opus-4-6[1m]", 1_000_000],
    ["claude-opus-4-6", 200_000],
    ["claude-opus-4-20250514", 200_000],
    ["claude-sonnet-4-5@20250929", 200_000],
    ["claude-haiku-4-5-20251001", 200_000],
    ["claude-3-5-sonnet-20241022", 200_000],
    ["claude-next", undefined],
    ["my-opus", undefined],
  ])("knows the model window of %s", (model, expected) => {
    expect(claudeContextWindowMax(model)).toBe(expected);
  });

  it("counts a native 1M model against the 400k auto-compact window by default", () => {
    expect(parseClaudeSnapshot([assistantLine({ input: 196_000 })], "claude:s").usage).toMatchObject({
      contextWindowUsedTokens: 196_000,
      contextWindowMaxTokens: 400_000,
    });
    // `auto` was the full window before 2.1.334, and is for models that only reach 1M through `[1m]`.
    expect(windowFor({}, { cliVersion: "2.1.333" })).toBe(1_000_000);
    expect(windowFor({}, { cliVersion: "2.1.334" })).toBe(400_000);
    expect(windowFor({}, { model: "claude-opus-4-6[1m]" })).toBe(1_000_000);
    expect(windowFor({}, { model: "claude-opus-4-6" })).toBe(200_000);
  });

  it("uses the model window once usage shows that the session runs past the computed one", () => {
    expect(windowFor({}, { usedTokens: 400_001 })).toBe(1_000_000);
    expect(windowFor({ autoCompactWindow: 200_000 }, { usedTokens: 250_000 })).toBe(1_000_000);
    expect(windowFor({}, { model: "claude-opus-4-6", usedTokens: 300_000 })).toBe(1_000_000);
  });

  it("applies the environment, per-model and global window in that order, capped at the model window", () => {
    const all = {
      env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "300k" },
      modelSettings: { [OPUS]: { autoCompactWindow: 500_000 }, "claude-sonnet-5": { autoCompactWindow: 250_000 } },
      autoCompactWindow: 600_000,
    };
    expect(windowFor(all)).toBe(300_000);
    expect(windowFor({ ...all, env: {} })).toBe(500_000);
    expect(windowFor({ ...all, env: {} }, { model: "us.anthropic.claude-opus-5-5-v1:0" })).toBe(500_000);
    expect(windowFor({ ...all, env: {} }, { model: "claude-haiku-5-5" })).toBe(600_000);
    expect(windowFor({ autoCompactWindow: 600_000 }, { model: "claude-opus-4-6" })).toBe(200_000);
  });

  it("reads window values as Claude Code does", () => {
    const env = (value: string) => windowFor({ env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: value } });
    expect(env("1M")).toBe(1_000_000);
    expect(env("250000")).toBe(250_000);
    expect(env("200")).toBe(100_000);
    expect(env("lots")).toBe(400_000);
    expect(windowFor({ autoCompactWindow: 5_000 })).toBe(400_000);
    expect(windowFor({ autoCompactWindow: "500k", modelSettings: [], env: null })).toBe(400_000);
  });

  it("honours switches that turn off auto-compact or the 1M window", () => {
    expect(windowFor({ autoCompactEnabled: false, autoCompactWindow: 300_000 })).toBe(1_000_000);
    expect(windowFor({ env: { DISABLE_AUTO_COMPACT: "1" } })).toBe(1_000_000);
    expect(windowFor({ env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "80" } })).toBe(1_000_000);
    expect(windowFor({ env: { CLAUDE_CODE_DISABLE_1M_CONTEXT: "1" } })).toBe(200_000);
  });

  it("picks up the user's settings.json, and changes to it, only for local panes", async () => {
    const home = await mkdtemp(join(tmpdir(), "claude-window-"));
    tempDirs.push(home);
    await mkdir(join(home, ".claude"));
    const settingsPath = join(home, ".claude", "settings.json");
    await writeFile(settingsPath, JSON.stringify({ modelSettings: { [OPUS]: { autoCompactWindow: 500_000 } } }));
    const path = join(home, "s.jsonl");
    await writeFile(path, `${assistantLine({ input: 196_000 })}\n`);

    const locator = { path, nativeSessionKey: "s", resolved: true, pathContext: { home, env: {} } };
    const local = openClaudeTranscript(locator);
    const remote = openClaudeTranscript({ ...locator, remote: true });
    try {
      expect((await local.snapshot()).usage?.contextWindowMaxTokens).toBe(500_000);
      expect((await remote.snapshot()).usage?.contextWindowMaxTokens).toBe(400_000);

      await writeFile(settingsPath, JSON.stringify({ autoCompactWindow: 1_000_000 }));
      await writeFile(path, `${assistantLine({ input: 197_000, uuid: "a2", parentUuid: "a1" })}\n`, { flag: "a" });
      expect((await local.snapshot()).usage).toMatchObject({
        contextWindowUsedTokens: 197_000,
        contextWindowMaxTokens: 1_000_000,
      });
    } finally {
      local.close();
      remote.close();
    }
  });

  it("lists aliases and versioned ids with the model's own window", () => {
    const { models } = buildClaudeCatalog({ configuredModel: "claude-opus-4-6" });
    const windowOf = (id: string) => models.find((model) => model.id === id)?.contextWindow;
    expect(windowOf("claude-opus-4-6")).toBe(200_000);
    for (const alias of ["sonnet", "opus", "haiku", "opusplan"]) expect(windowOf(alias)).toBe(1_000_000);
  });
});

describe("Claude context usage after a compaction", () => {
  const boundary = (compactMetadata: Record<string, unknown>, uuid = "cmp", logicalParentUuid = "a2") =>
    JSON.stringify({ type: "system", subtype: "compact_boundary", uuid, parentUuid: null, logicalParentUuid, compactMetadata });
  const before = [
    assistantLine({ uuid: "a1", input: 44_000 }),
    assistantLine({ uuid: "a2", parentUuid: "a1", input: 367_000 }),
  ];
  const compaction = boundary({ trigger: "auto", preTokens: 383_889, postTokens: 39_472 });
  const usageOf = (lines: string[]) => parseClaudeSnapshot(lines, "claude:s").usage;

  it("estimates the size from the kept messages plus the first request until the next reply", () => {
    expect(usageOf(before)).not.toHaveProperty("contextWindowUsedEstimated");
    expect(usageOf([...before, compaction])).toMatchObject({
      contextWindowUsedTokens: 83_472,
      contextWindowUsedEstimated: true,
      contextWindowMaxTokens: 400_000,
    });

    const replied = usageOf([...before, compaction, assistantLine({ uuid: "a3", parentUuid: "cmp", input: 100_000 })]);
    expect(replied).toMatchObject({ contextWindowUsedTokens: 100_000 });
    expect(replied).not.toHaveProperty("contextWindowUsedEstimated");
  });

  it("never estimates more than the size before the compaction", () => {
    const lines = [assistantLine({ uuid: "a2", input: 300_000 }), compaction];
    expect(usageOf(lines)).toMatchObject({ contextWindowUsedTokens: 300_000, contextWindowUsedEstimated: true });
  });

  it.each([
    ["postTokens is missing", [...before, boundary({ trigger: "auto", preTokens: 383_889 })]],
    ["no request came before it", [boundary({ trigger: "auto", postTokens: 39_472 })]],
  ])("drops the old size when %s", (_name, lines) => {
    const usage = usageOf(lines) ?? {};
    expect(usage).not.toHaveProperty("contextWindowUsedTokens");
    expect(usage).not.toHaveProperty("contextWindowUsedEstimated");
  });

  it("updates an open transcript when the compaction is appended", async () => {
    const home = await mkdtemp(join(tmpdir(), "claude-compact-"));
    tempDirs.push(home);
    const path = join(home, "s.jsonl");
    await writeFile(path, `${before.join("\n")}\n`);
    const transcript = openClaudeTranscript({ path, nativeSessionKey: "s", resolved: true, pathContext: { home, env: {} } });
    try {
      expect((await transcript.snapshot()).usage?.contextWindowUsedTokens).toBe(367_000);
      await writeFile(path, `${compaction}\n`, { flag: "a" });
      expect((await transcript.snapshot()).usage).toMatchObject({
        contextWindowUsedTokens: 83_472,
        contextWindowUsedEstimated: true,
      });
    } finally {
      transcript.close();
    }
  });
});
