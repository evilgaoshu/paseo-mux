import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { PaneProcessInfo, PaneProcessInfoProcess } from "../server/backend/protocol.js";
import {
  createProcessMatcher,
  extractProgramName,
  findForegroundLeader,
  firstPositionalArgIndex,
  matchesName,
} from "../server/harness/kit/process-match.js";

function pane(
  processes: PaneProcessInfoProcess[],
  pgid: number | null | undefined = 100,
): PaneProcessInfo {
  return {
    pane_id: "pane-1",
    foreground_process_group_id: pgid,
    foreground_processes: processes,
  };
}

describe("kit/process-match", () => {
  it("extractProgramName handles all four basename styles and empty inputs", () => {
    expect(extractProgramName(null)).toBe("");
    expect(extractProgramName(undefined)).toBe("");
    expect(extractProgramName("")).toBe("");

    // Default style is slash-or-backslash.
    expect(extractProgramName("/usr/local/bin/tool")).toBe("tool");
    expect(extractProgramName("C:\\tools\\tool.exe")).toBe("tool.exe");
    expect(extractProgramName("-tool", "slash-or-backslash")).toBe("-tool");
    expect(extractProgramName("-/usr/bin/tool", "slash-or-backslash")).toBe("tool");
    expect(extractProgramName("/usr/bin/-tool", "slash-or-backslash")).toBe("-tool");

    // dash-then-slash-or-backslash strips one leading dash before splitting on / or \.
    expect(extractProgramName("-tool", "dash-then-slash-or-backslash")).toBe("tool");
    expect(extractProgramName("-/usr/bin/tool", "dash-then-slash-or-backslash")).toBe("tool");
    expect(extractProgramName("-C:\\tools\\tool", "dash-then-slash-or-backslash")).toBe("tool");
    expect(extractProgramName("/usr/bin/-tool", "dash-then-slash-or-backslash")).toBe("-tool");
    expect(extractProgramName("--tool", "dash-then-slash-or-backslash")).toBe("-tool");

    // slash-only splits only on '/' and keeps leading '-'.
    expect(extractProgramName("/usr/bin/tool", "slash-only")).toBe("tool");
    expect(extractProgramName("C:\\tools\\tool", "slash-only")).toBe("C:\\tools\\tool");
    expect(extractProgramName("-tool", "slash-only")).toBe("-tool");

    // slash-then-dash splits on '/' first, then strips one leading '-'.
    expect(extractProgramName("-tool", "slash-then-dash")).toBe("tool");
    expect(extractProgramName("/usr/bin/-tool", "slash-then-dash")).toBe("tool");
    expect(extractProgramName("-/usr/bin/tool", "slash-then-dash")).toBe("tool");
    expect(extractProgramName("C:\\tools\\tool", "slash-then-dash")).toBe("C:\\tools\\tool");
  });

  it("matchesName supports Set, string array, and RegExp, and rejects empty strings", () => {
    expect(matchesName("", new Set([""]))).toBe(false);
    expect(matchesName("", /.*/)).toBe(false);
    expect(matchesName("alpha", new Set(["alpha", "beta"]))).toBe(true);
    expect(matchesName("gamma", new Set(["alpha", "beta"]))).toBe(false);
    expect(matchesName("alpha", ["alpha", "beta"])).toBe(true);
    expect(matchesName("gamma", ["alpha", "beta"])).toBe(false);
    expect(matchesName("Tool.EXE", /^tool(?:\.exe)?$/i)).toBe(true);
    expect(matchesName("other", /^tool(?:\.exe)?$/i)).toBe(false);
  });

  it("firstPositionalArgIndex finds the first non-flag argument from startIndex", () => {
    expect(firstPositionalArgIndex([])).toBe(-1);
    expect(firstPositionalArgIndex(["-v", "--json", "--"])).toBe(-1);
    expect(firstPositionalArgIndex(["--flag", "sub", "arg"])).toBe(1);
    expect(firstPositionalArgIndex(["--flag", "script.js", "-x", "sub"], 2)).toBe(3);
    expect(firstPositionalArgIndex(["script.js", "--flag"], 1)).toBe(-1);
  });

  it("findForegroundLeader returns the first matching leader or undefined", () => {
    expect(findForegroundLeader(pane([{ pid: 100, name: "tool" }], null))).toBeUndefined();
    expect(findForegroundLeader(pane([{ pid: 100, name: "tool" }], 0))).toBeUndefined();
    expect(findForegroundLeader(pane([{ pid: 200, name: "tool" }], 100))).toBeUndefined();
    expect(
      findForegroundLeader(
        pane(
          [
            { pid: 100, name: "first" },
            { pid: 100, name: "second" },
          ],
          100,
        ),
      ),
    ).toEqual({ pid: 100, name: "first" });
  });

  it("createProcessMatcher supports directNameMatch modes, normalizeProcName, and excludedSubcommands", () => {
    const fallbackMatcher = createProcessMatcher({
      basenameStyle: "slash-or-backslash",
      binaryNames: /^demo(?:\.exe)?$/i,
      directNameMatch: "argv0-or-fallback-name",
      excludedSubcommands: ["headless", "batch"],
    });
    expect(fallbackMatcher(pane([{ pid: 100, name: "other", argv0: "DEMO.EXE", argv: ["DEMO.EXE", "chat"] }]))).toBe(true);
    expect(fallbackMatcher(pane([{ pid: 100, name: "demo", argv0: "wrapper" }]))).toBe(false);
    expect(fallbackMatcher(pane([{ pid: 100, name: "demo", argv0: "" }]))).toBe(true);
    expect(fallbackMatcher(pane([{ pid: 100, name: "demo", argv0: "demo", argv: ["demo", "--quiet", "headless"] }]))).toBe(false);

    const rawNameMatcher = createProcessMatcher({
      basenameStyle: "slash-only",
      binaryNames: ["demo"],
      directNameMatch: "argv0-or-fallback-name",
      normalizeProcName: false,
    });
    expect(rawNameMatcher(pane([{ pid: 100, name: "demo", argv0: "" }]))).toBe(true);
    expect(rawNameMatcher(pane([{ pid: 100, name: "/usr/bin/demo", argv0: "" }]))).toBe(false);

    const anyOfMatcher = createProcessMatcher({
      basenameStyle: "slash-then-dash",
      binaryNames: ["demo"],
      directNameMatch: "any-of-name-argv0-argv",
      leaderLookup: "find",
    });
    expect(anyOfMatcher(pane([{ pid: 100, name: "x", argv0: "y", argv: ["/bin/demo"] }]))).toBe(true);
    expect(
      anyOfMatcher(
        pane([
          { pid: 100, name: "shell", argv0: "shell" },
          { pid: 100, name: "demo", argv0: "demo" },
        ]),
      ),
    ).toBe(false);
  });

  it("createProcessMatcher supports extraMatch and interpreter script/token/subcommand matching", () => {
    const matcher = createProcessMatcher({
      basenameStyle: "slash-or-backslash",
      binaryNames: ["demo"],
      directNameMatch: "argv0-or-name",
      excludedSubcommands: ["exec"],
      extraMatch: ({ rawArgv0 }) => rawArgv0.endsWith("/versions/1.0.0"),
      interpreter: {
        names: ["node", "bun"],
        scriptPattern: /(?:^|\/)demo-cli\.js$/,
        excludedArgvTokens: ["--rpc"],
      },
    });

    // Direct match takes precedence (and enforces excludedSubcommands without falling through).
    expect(matcher(pane([{ pid: 100, name: "demo", argv0: "demo", argv: ["demo", "exec"] }]))).toBe(false);
    // extraMatch succeeds when direct match fails.
    expect(matcher(pane([{ pid: 100, name: "1.0.0", argv0: "/opt/demo/versions/1.0.0" }]))).toBe(true);
    // Interpreter match with flags before script and interactive subcommand after script.
    expect(
      matcher(pane([{ pid: 100, name: "bun", argv0: "bun", argv: ["bun", "--smol", "/opt/demo-cli.js", "tui"] }])),
    ).toBe(true);
    // Interpreter match rejects excluded subcommand after script.
    expect(
      matcher(pane([{ pid: 100, name: "node", argv0: "node", argv: ["node", "/opt/demo-cli.js", "--json", "exec"] }])),
    ).toBe(false);
    // Interpreter match rejects excluded argv token anywhere in argv.
    expect(
      matcher(pane([{ pid: 100, name: "node", argv0: "node", argv: ["node", "/opt/demo-cli.js", "--rpc"] }])),
    ).toBe(false);
    // Non-interpreter runtime fails.
    expect(matcher(pane([{ pid: 100, name: "python", argv0: "python", argv: ["python", "/opt/demo-cli.js"] }]))).toBe(false);
  });

  it("stays strictly harness-neutral (no adapter names in code, strings, or comments)", async () => {
    const path = fileURLToPath(new URL("../server/harness/kit/process-match.ts", import.meta.url));
    const source = await readFile(path, "utf8");
    expect(source).not.toMatch(/(?:^|[^a-z0-9])(?:pi|agy)(?:$|[^a-z0-9])|claude|codex|antigravity/i);
  });
});
