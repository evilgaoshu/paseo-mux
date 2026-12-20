import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { classifyClaudeStatusLine, upsertClaudeStatusLineConfig } from "../server/hooks-config.mjs";
import {
  buildChainedStatusLineCommand,
  parseChainedStatusLineCommand,
  unchainStatusLine,
} from "../server/statusline-chain.mjs";
import { CLAUDE_STATUSLINE_SCRIPT_NAME, removeClaudeStatusLineConfig } from "../server/uninstall-cleanup-core.mjs";

const SCRIPT = `/home/u s'er/.claude/hooks/${CLAUDE_STATUSLINE_SCRIPT_NAME}`;
const ORIGINALS = [
  "python3 ~/.claude/statusline.py",
  "  npx -y ccstatusline@latest  ",
  `printf '%s\\n' "it's $HOME" | sed 's/a/b/' && echo done`,
  "echo 'a'\\''b' \\\\ $(date)\nsecond line",
  "'''",
];

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "paseo-mux-statusline-chain-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("statusLine chaining", () => {
  it.each(ORIGINALS)("round-trips the original command exactly: %j", (original) => {
    const chained = buildChainedStatusLineCommand(SCRIPT, original);
    expect(parseChainedStatusLineCommand(chained, CLAUDE_STATUSLINE_SCRIPT_NAME)).toEqual({
      scriptPath: SCRIPT,
      originalCommand: original,
    });
    // The shell sees the same two words the parser does.
    const words = spawnSync("/bin/sh", ["-c", `set -- ${chained}; printf '%s\\0' "$@"`], { encoding: "utf8" });
    expect(words.stdout).toBe(`${SCRIPT}\0--chain\0${original}\0`);
  });

  it("rejects anything that is not exactly a chained managed command", () => {
    const parse = (command: unknown) => parseChainedStatusLineCommand(command, CLAUDE_STATUSLINE_SCRIPT_NAME);
    expect(parse("python3 ~/.claude/statusline.py")).toBeNull();
    expect(parse(SCRIPT)).toBeNull();
    expect(parse("'/x/other-statusline.sh' --chain 'echo hi'")).toBeNull();
    expect(parse(`'${SCRIPT}' --chain 'echo hi'`)).toBeNull(); // unescaped quote in the script path
    expect(parse(`${buildChainedStatusLineCommand("/x/y.sh", "echo")}`)).toBeNull();
    expect(parse(`${buildChainedStatusLineCommand(`/x/${CLAUDE_STATUSLINE_SCRIPT_NAME}`, "echo hi")}; rm -rf /`)).toBeNull();
    expect(parse(`'/x/${CLAUDE_STATUSLINE_SCRIPT_NAME}' --chain '   '`)).toBeNull();
    expect(parse(`'/x/${CLAUDE_STATUSLINE_SCRIPT_NAME}' --chain 'unterminated`)).toBeNull();
    expect(parse(42)).toBeNull();
  });

  it("classifies statusLines and keeps the user's other keys when unchaining", () => {
    const chained = { padding: 2, type: "command", command: buildChainedStatusLineCommand(SCRIPT, "echo hi") };
    expect(classifyClaudeStatusLine(undefined, SCRIPT)).toBe("absent");
    expect(classifyClaudeStatusLine({ type: "command", command: SCRIPT }, SCRIPT)).toBe("managed");
    expect(classifyClaudeStatusLine(chained, SCRIPT)).toBe("chained");
    expect(classifyClaudeStatusLine({ type: "command", command: "echo hi" }, SCRIPT)).toBe("chainable");
    expect(classifyClaudeStatusLine({ type: "static", text: "hi" }, SCRIPT)).toBe("foreign");
    expect(classifyClaudeStatusLine({ type: "command", command: "  " }, SCRIPT)).toBe("foreign");
    expect(classifyClaudeStatusLine("echo hi", SCRIPT)).toBe("foreign");
    expect(unchainStatusLine(chained, CLAUDE_STATUSLINE_SCRIPT_NAME)).toEqual({ padding: 2, type: "command", command: "echo hi" });
    expect(unchainStatusLine({ type: "command", command: "echo hi" }, CLAUDE_STATUSLINE_SCRIPT_NAME)).toBeNull();
  });

  it("chains on install, moves the chain to a new script path, and restores the original byte for byte on removal", async () => {
    const settings = join(dir, "settings.json");
    const original = { theme: "dark", statusLine: { type: "command", command: ORIGINALS[2], padding: 0 }, model: "opus" };
    const originalText = `${JSON.stringify(original, null, 2)}\n`;
    await writeFile(settings, originalText);

    expect(upsertClaudeStatusLineConfig(settings, SCRIPT, true)).toBe("chained");
    expect(await readFile(settings, "utf8")).toBe(originalText); // dry run writes nothing
    expect(upsertClaudeStatusLineConfig(settings, SCRIPT, false)).toBe("chained");
    expect(upsertClaudeStatusLineConfig(settings, SCRIPT, false)).toBe("unchanged");
    const moved = "/new/home/.claude/hooks/" + CLAUDE_STATUSLINE_SCRIPT_NAME;
    expect(upsertClaudeStatusLineConfig(settings, moved, false)).toBe("updated");
    expect(JSON.parse(await readFile(settings, "utf8")).statusLine.command).toBe(
      buildChainedStatusLineCommand(moved, ORIGINALS[2] as string),
    );

    expect(removeClaudeStatusLineConfig(settings, moved)).toBe("removed");
    expect(await readFile(settings, "utf8")).toBe(originalText);
    expect(removeClaudeStatusLineConfig(settings, moved)).toBe("unchanged");
  });
});
