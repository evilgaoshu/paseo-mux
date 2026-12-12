import { describe, expect, it } from "vitest";
import type { PaneProcessInfo, PaneProcessInfoProcess } from "../server/backend/protocol.js";
import { agyAdapter, isAgyProcess } from "../server/harness/agy/adapter.js";
import { claudeAdapter, isClaudeProcess } from "../server/harness/claude/adapter.js";
import { codexAdapter, isCodexProcess } from "../server/harness/codex/adapter.js";
import { genericAdapter } from "../server/harness/generic/adapter.js";
import { isPiProcess, piAdapter } from "../server/harness/pi/adapter.js";

function makePaneInfo(
  proc: Partial<PaneProcessInfoProcess> & { name: string },
  overrides: Partial<PaneProcessInfo> = {},
): PaneProcessInfo {
  const pid = proc.pid ?? 100;
  return {
    pane_id: "pane-1",
    shell_pid: 50,
    foreground_process_group_id: 100,
    tty: "/dev/pts/1",
    foreground_processes: [{ pid, ...proc }],
    ...overrides,
  };
}

describe("harness isOccupant characterization (pre-kit extraction)", () => {
  it("wires each adapter's isOccupant to its process matcher", () => {
    expect(claudeAdapter.isOccupant).toBe(isClaudeProcess);
    expect(codexAdapter.isOccupant).toBe(isCodexProcess);
    expect(agyAdapter.isOccupant).toBe(isAgyProcess);
    expect(piAdapter.isOccupant).toBe(isPiProcess);
    expect(typeof genericAdapter.isOccupant).toBe("function");
  });

  describe("foreground leader resolution across all 5 adapters", () => {
    const adapters: Array<[string, { isOccupant: (info: PaneProcessInfo) => boolean }, Partial<PaneProcessInfoProcess> & { name: string }]> = [
      ["claude", claudeAdapter, { name: "claude", argv0: "claude", argv: ["claude"] }],
      ["codex", codexAdapter, { name: "codex", argv0: "codex", argv: ["codex"] }],
      ["agy", agyAdapter, { name: "agy", argv0: "agy", argv: ["agy"] }],
      ["pi", piAdapter, { name: "pi", argv0: "pi", argv: ["pi"] }],
      ["generic", genericAdapter, { name: "grok", argv0: "grok", argv: ["grok"] }],
    ];

    it.each(adapters)("%s rejects null/undefined/0 pgid, empty list, or non-leader pid", (_id, adapter, validProc) => {
      expect(adapter.isOccupant(makePaneInfo(validProc, { foreground_process_group_id: null }))).toBe(false);
      expect(adapter.isOccupant(makePaneInfo(validProc, { foreground_process_group_id: undefined }))).toBe(false);
      expect(adapter.isOccupant(makePaneInfo(validProc, { foreground_process_group_id: 0 }))).toBe(false);
      expect(adapter.isOccupant(makePaneInfo(validProc, { foreground_processes: [] }))).toBe(false);
      expect(adapter.isOccupant(makePaneInfo({ ...validProc, pid: 999 }, { foreground_process_group_id: 100 }))).toBe(false);
    });

    it("preserves .some() (claude/codex/pi) vs .find() (agy/generic) when duplicate leader pids appear", () => {
      const dupes = (match: PaneProcessInfoProcess): PaneProcessInfo => ({
        pane_id: "pane-1",
        foreground_process_group_id: 100,
        foreground_processes: [{ pid: 100, name: "zsh", argv0: "-zsh", argv: ["-zsh"] }, match],
      });

      expect(isClaudeProcess(dupes({ pid: 100, name: "claude", argv0: "claude", argv: ["claude"] }))).toBe(true);
      expect(isCodexProcess(dupes({ pid: 100, name: "codex", argv0: "codex", argv: ["codex"] }))).toBe(true);
      expect(isPiProcess(dupes({ pid: 100, name: "pi", argv0: "pi", argv: ["pi"] }))).toBe(true);
      // agy and generic use `.find`, so the first pid===pgid entry wins.
      expect(isAgyProcess(dupes({ pid: 100, name: "agy", argv0: "agy", argv: ["agy"] }))).toBe(false);
      expect(genericAdapter.isOccupant(dupes({ pid: 100, name: "grok", argv0: "grok", argv: ["grok"] }))).toBe(false);
    });
  });

  describe("baseName / programName normalization differences", () => {
    it("claude strips a single leading '-' before splitting on '/' or '\\\\'", () => {
      expect(isClaudeProcess(makePaneInfo({ name: "other", argv0: "-claude" }))).toBe(true);
      expect(isClaudeProcess(makePaneInfo({ name: "other", argv0: "-/usr/local/bin/claude" }))).toBe(true);
      expect(isClaudeProcess(makePaneInfo({ name: "other", argv0: "-C:\\tools\\claude-code" }))).toBe(true);
      // Because '-' is stripped before splitting the path, '/usr/bin/-claude' keeps '-claude'.
      expect(isClaudeProcess(makePaneInfo({ name: "other", argv0: "/usr/bin/-claude" }))).toBe(false);
      expect(isClaudeProcess(makePaneInfo({ name: "other", argv0: "--claude" }))).toBe(false);
    });

    it("codex splits on '/' or '\\\\' and preserves any leading '-'", () => {
      expect(isCodexProcess(makePaneInfo({ name: "other", argv0: "/usr/local/bin/codex" }))).toBe(true);
      expect(isCodexProcess(makePaneInfo({ name: "other", argv0: "C:\\tools\\codex.exe" }))).toBe(true);
      expect(isCodexProcess(makePaneInfo({ name: "other", argv0: "-codex" }))).toBe(false);
      expect(isCodexProcess(makePaneInfo({ name: "other", argv0: "/usr/bin/-codex" }))).toBe(false);
      expect(isCodexProcess(makePaneInfo({ name: "other", argv0: "-/usr/bin/codex" }))).toBe(true);
    });

    it("pi splits argv0 on '/' only, keeps leading '-', and does NOT normalize process.name", () => {
      expect(isPiProcess(makePaneInfo({ name: "node", argv0: "/usr/local/bin/pi" }))).toBe(true);
      expect(isPiProcess(makePaneInfo({ name: "node", argv0: "-/usr/local/bin/pi" }))).toBe(true);
      expect(isPiProcess(makePaneInfo({ name: "node", argv0: "C:\\tools\\pi" }))).toBe(false);
      expect(isPiProcess(makePaneInfo({ name: "node", argv0: "-pi" }))).toBe(false);
      expect(isPiProcess(makePaneInfo({ name: "node", argv0: "/usr/bin/-pi" }))).toBe(false);
      // `process.name` is compared raw without `baseName`.
      expect(isPiProcess(makePaneInfo({ name: "pi", argv0: "" }))).toBe(true);
      expect(isPiProcess(makePaneInfo({ name: "/usr/bin/pi", argv0: "" }))).toBe(false);
      expect(isPiProcess(makePaneInfo({ name: "/usr/bin/node", argv0: "", argv: ["", "/opt/bin/pi"] }))).toBe(false);
      expect(isPiProcess(makePaneInfo({ name: "node", argv0: "", argv: ["", "/opt/bin/pi"] }))).toBe(true);
    });

    it("agy and generic split on '/' only, then strip a single leading '-'", () => {
      expect(isAgyProcess(makePaneInfo({ name: "other", argv0: "-agy" }))).toBe(true);
      expect(isAgyProcess(makePaneInfo({ name: "other", argv0: "/usr/bin/-agy" }))).toBe(true);
      expect(isAgyProcess(makePaneInfo({ name: "other", argv0: "-/usr/bin/agy" }))).toBe(true);
      expect(isAgyProcess(makePaneInfo({ name: "other", argv0: "C:\\tools\\agy" }))).toBe(false);

      expect(genericAdapter.isOccupant(makePaneInfo({ name: "-zsh" }))).toBe(false);
      expect(genericAdapter.isOccupant(makePaneInfo({ name: "/bin/-zsh" }))).toBe(false);
      expect(genericAdapter.isOccupant(makePaneInfo({ name: "C:\\Windows\\zsh" }))).toBe(true);
    });
  });

  describe("direct binary matching and name/argv0/argv[0] precedence", () => {
    it("claude matches argv0 OR name unconditionally, plus Linux versioned paths and version-only comm", () => {
      // Matches via name even when argv0 is a different non-empty value.
      expect(isClaudeProcess(makePaneInfo({ name: "claude", argv0: "wrapper", argv: ["wrapper"] }))).toBe(true);
      expect(isClaudeProcess(makePaneInfo({ name: "/opt/bin/claude-code", argv0: "wrapper" }))).toBe(true);
      // Matches via argv[0] when argv0 is empty/null.
      expect(isClaudeProcess(makePaneInfo({ name: "2.1.337", argv0: "", argv: ["/opt/bin/claude"] }))).toBe(true);
      // Does NOT match argv[0] when argv0 is non-empty and name doesn't match.
      expect(isClaudeProcess(makePaneInfo({ name: "wrapper", argv0: "wrapper", argv: ["claude"] }))).toBe(false);
      // Case-sensitive.
      expect(isClaudeProcess(makePaneInfo({ name: "CLAUDE", argv0: "CLAUDE" }))).toBe(false);
      // Trailing slash argv0 normalizes to "" and falls through to name.
      expect(isClaudeProcess(makePaneInfo({ name: "node", argv0: "/", argv: ["node", "/opt/bin/claude"] }))).toBe(true);

      // Versioned binary path in rawArgv0 (POSIX and Windows).
      expect(
        isClaudeProcess(makePaneInfo({ name: "other", argv0: "/home/u/.local/share/claude/versions/2.1.337" })),
      ).toBe(true);
      expect(
        isClaudeProcess(
          makePaneInfo({ name: "other", argv0: "", argv: ["C:\\Users\\u\\.local\\share\\claude\\versions\\2.1.337"] }),
        ),
      ).toBe(true);
      expect(
        isClaudeProcess(makePaneInfo({ name: "other", argv0: "/home/u/.local/share/claude/versions/2.1.337/sub" })),
      ).toBe(false);

      // Linux version-only comm + CLAUDE_VERSION_BIN anywhere in argv.
      expect(
        isClaudeProcess(
          makePaneInfo({
            name: "2.1.337-beta.1",
            argv0: "2.1.337-beta.1",
            argv: ["wrapper", "/home/u/.local/share/claude/versions/2.1.337-beta.1"],
          }),
        ),
      ).toBe(true);
      expect(
        isClaudeProcess(
          makePaneInfo({
            name: "2.1.337+build",
            argv0: "2.1.337+build",
            argv: ["wrapper", "/home/u/.local/share/claude/versions/2.1.337+build"],
          }),
        ),
      ).toBe(true);
      // VERSION_ONLY_COMM allows [-+] only at the start of the suffix, not both `-...` and `+...`.
      expect(
        isClaudeProcess(
          makePaneInfo({
            name: "2.1.337-beta.1+build",
            argv0: "2.1.337-beta.1+build",
            argv: ["wrapper", "/home/u/.local/share/claude/versions/2.1.337-beta.1+build"],
          }),
        ),
      ).toBe(false);
      expect(isClaudeProcess(makePaneInfo({ name: "2.1.337", argv0: "2.1.337", argv: ["2.1.337"] }))).toBe(false);
      expect(
        isClaudeProcess(
          makePaneInfo({
            name: "not-semver",
            argv0: "wrapper",
            argv: ["wrapper", "/home/u/.local/share/claude/versions/2.1.337"],
          }),
        ),
      ).toBe(false);
    });

    it("codex matches case-insensitive CODEX_BINARY on argv0, or on name ONLY when !argv0", () => {
      for (const bin of ["codex", "CODEX", "codex.exe", "CODEX.EXE", "codex-aarch64-apple-darwin", "codex-0.172.0_rc1"]) {
        expect(isCodexProcess(makePaneInfo({ name: "other", argv0: bin })), bin).toBe(true);
      }
      expect(isCodexProcess(makePaneInfo({ name: "other", argv0: "codex2" }))).toBe(false);
      // name is NOT checked when argv0 is non-empty.
      expect(isCodexProcess(makePaneInfo({ name: "codex", argv0: "wrapper", argv: ["wrapper"] }))).toBe(false);
      // name IS checked when argv0 and argv[0] are empty/absent, or baseName(argv0) is "".
      expect(isCodexProcess(makePaneInfo({ name: "codex", argv0: null }))).toBe(true);
      expect(isCodexProcess(makePaneInfo({ name: "/opt/bin/CODEX.EXE", argv0: "" }))).toBe(true);
      expect(isCodexProcess(makePaneInfo({ name: "codex", argv0: "/" }))).toBe(true);
      // argv[0] is used when argv0 is empty.
      expect(isCodexProcess(makePaneInfo({ name: "other", argv0: "", argv: ["/opt/bin/codex"] }))).toBe(true);
      // argv[0] is ignored when argv0 is non-empty.
      expect(isCodexProcess(makePaneInfo({ name: "other", argv0: "wrapper", argv: ["codex"] }))).toBe(false);
    });

    it("agy checks all three [name, argv0, argv[0]] independently (case-sensitive)", () => {
      for (const bin of ["agy", "antigravity", "antigravity-cli"]) {
        expect(isAgyProcess(makePaneInfo({ name: bin, argv0: "wrapper", argv: ["wrapper"] })), `name=${bin}`).toBe(true);
        expect(isAgyProcess(makePaneInfo({ name: "other", argv0: bin, argv: ["wrapper"] })), `argv0=${bin}`).toBe(true);
        expect(isAgyProcess(makePaneInfo({ name: "other", argv0: "wrapper", argv: [`/opt/bin/${bin}`] })), `argv[0]=${bin}`).toBe(true);
      }
      expect(isAgyProcess(makePaneInfo({ name: "AGY", argv0: "AGY", argv: ["AGY"] }))).toBe(false);
    });

    it("pi matches argv0 === 'pi' or (process.name === 'pi' && !argv0), case-sensitive", () => {
      expect(isPiProcess(makePaneInfo({ name: "node", argv0: "pi" }))).toBe(true);
      expect(isPiProcess(makePaneInfo({ name: "node", argv0: "", argv: ["/opt/bin/pi"] }))).toBe(true);
      expect(isPiProcess(makePaneInfo({ name: "pi", argv0: null }))).toBe(true);
      expect(isPiProcess(makePaneInfo({ name: "pi", argv0: "/" }))).toBe(true);
      // name is NOT checked when argv0 is non-empty.
      expect(isPiProcess(makePaneInfo({ name: "pi", argv0: "wrapper", argv: ["wrapper"] }))).toBe(false);
      // argv[0] is ignored when argv0 is non-empty.
      expect(isPiProcess(makePaneInfo({ name: "other", argv0: "wrapper", argv: ["pi"] }))).toBe(false);
      expect(isPiProcess(makePaneInfo({ name: "PI", argv0: "PI" }))).toBe(false);
    });

    it("generic uses denylist on [name, argv0] (shells + login/tmux/screen/zellij) and ignores argv", () => {
      const denied = [
        "bash", "zsh", "fish", "sh", "dash", "ash", "ksh", "csh", "tcsh", "nu", "pwsh", "xonsh", "elvish",
        "login", "tmux", "screen", "zellij",
      ];
      for (const prog of denied) {
        expect(genericAdapter.isOccupant(makePaneInfo({ name: prog, argv0: "agent" })), `name=${prog}`).toBe(false);
        expect(genericAdapter.isOccupant(makePaneInfo({ name: "agent", argv0: `/usr/bin/${prog}` })), `argv0=${prog}`).toBe(false);
      }
      // argv[0] is not inspected by generic.
      expect(genericAdapter.isOccupant(makePaneInfo({ name: "agent", argv0: "agent", argv: ["zsh"] }))).toBe(true);
      // Arbitrary non-denylisted programs (including Object.prototype property names) are accepted.
      for (const allowed of ["grok", "aider", "2.1.337", "constructor", "toString", "__proto__"]) {
        expect(genericAdapter.isOccupant(makePaneInfo({ name: allowed, argv0: null })), allowed).toBe(true);
      }
    });
  });

  describe("interpreter + script matching", () => {
    it("claude supports node, nodejs, and bun with '/' and '\\\\' script paths", () => {
      for (const rt of ["node", "nodejs", "bun"]) {
        expect(
          isClaudeProcess(makePaneInfo({ name: rt, argv0: rt, argv: [rt, "/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js"] })),
          rt,
        ).toBe(true);
      }
      expect(
        isClaudeProcess(makePaneInfo({ name: "node", argv0: "node", argv: ["node", "--enable-source-maps", "claude"] })),
      ).toBe(true);
      expect(
        isClaudeProcess(makePaneInfo({ name: "node", argv0: "node", argv: ["node", "C:\\npm\\@anthropic-ai\\claude-code\\cli.mjs"] })),
      ).toBe(true);
      expect(
        isClaudeProcess(makePaneInfo({ name: "node", argv0: "node", argv: ["node", "/opt/bin/claude-code/dist/index.js"] })),
      ).toBe(true);
      // Non-.js/.mjs subpath fails.
      expect(
        isClaudeProcess(makePaneInfo({ name: "node", argv0: "node", argv: ["node", "/opt/@anthropic-ai/claude-code/cli.ts"] })),
      ).toBe(false);
      // Case-sensitive runtime name.
      expect(
        isClaudeProcess(makePaneInfo({ name: "Node", argv0: "Node", argv: ["Node", "/opt/bin/claude"] })),
      ).toBe(false);
      // Option taking a value causes naive first-non-flag scan to pick the option's operand instead of the script.
      expect(
        isClaudeProcess(makePaneInfo({ name: "node", argv0: "node", argv: ["node", "-r", "preload.js", "/opt/bin/claude"] })),
      ).toBe(false);
    });

    it("codex supports node and nodejs (NOT bun) and '/' only in CODEX_JS_ENTRY", () => {
      for (const rt of ["node", "nodejs"]) {
        expect(
          isCodexProcess(makePaneInfo({ name: rt, argv0: rt, argv: [rt, "/usr/lib/node_modules/@openai/codex/bin/codex.js"] })),
          rt,
        ).toBe(true);
        expect(
          isCodexProcess(makePaneInfo({ name: rt, argv0: rt, argv: [rt, "--no-warnings", "/opt/bin/codex"] })),
          `${rt}-bin`,
        ).toBe(true);
      }
      // bun is NOT in codex NODE_NAMES.
      expect(
        isCodexProcess(makePaneInfo({ name: "bun", argv0: "bun", argv: ["bun", "/usr/lib/node_modules/@openai/codex/bin/codex.js"] })),
      ).toBe(false);
      // Backslash paths do NOT match CODEX_JS_ENTRY.
      expect(
        isCodexProcess(makePaneInfo({ name: "node", argv0: "node", argv: ["node", "C:\\npm\\@openai\\codex\\bin\\codex.js"] })),
      ).toBe(false);
      // Bare codex.js without @openai/codex/bin/ prefix fails.
      expect(
        isCodexProcess(makePaneInfo({ name: "node", argv0: "node", argv: ["node", "/opt/bin/codex.js"] })),
      ).toBe(false);
      // Naive option-with-value skips nothing.
      expect(
        isCodexProcess(makePaneInfo({ name: "node", argv0: "node", argv: ["node", "-e", "console.log(1)", "/opt/bin/codex"] })),
      ).toBe(false);
    });

    it("pi supports node and nodejs (NOT bun) and '/' only in PI_ENTRY", () => {
      for (const rt of ["node", "nodejs"]) {
        expect(
          isPiProcess(makePaneInfo({ name: rt, argv0: rt, argv: [rt, "/x/pi-coding-agent/dist/cli.js"] })),
          rt,
        ).toBe(true);
        expect(
          isPiProcess(makePaneInfo({ name: rt, argv0: rt, argv: [rt, "--enable-source-maps", "/x/pi-coding-agent/dist/bundle/cli.js"] })),
          `${rt}-bundle`,
        ).toBe(true);
      }
      // bun is NOT in pi NODE_NAMES.
      expect(isPiProcess(makePaneInfo({ name: "bun", argv0: "bun", argv: ["bun", "/opt/bin/pi"] }))).toBe(false);
      // Backslash paths do NOT match PI_ENTRY.
      expect(
        isPiProcess(makePaneInfo({ name: "node", argv0: "node", argv: ["node", "C:\\npm\\pi-coding-agent\\dist\\cli.js"] })),
      ).toBe(false);
    });

    it("agy has no interpreter + script matching", () => {
      expect(isAgyProcess(makePaneInfo({ name: "node", argv0: "node", argv: ["node", "/usr/local/bin/agy"] }))).toBe(false);
      expect(isAgyProcess(makePaneInfo({ name: "bun", argv0: "bun", argv: ["bun", "/usr/local/bin/antigravity-cli"] }))).toBe(false);
    });
  });

  describe("subcommand and flag exclusions (including current quirks)", () => {
    it("codex rejects all 7 NON_TUI_SUBCOMMANDS on both direct and Node paths, but not behind value-taking flags", () => {
      const excluded = ["app-server", "exec", "e", "exec-server", "mcp", "mcp-server", "review"];
      for (const sub of excluded) {
        expect(isCodexProcess(makePaneInfo({ name: "codex", argv0: "codex", argv: ["codex", sub] })), `direct:${sub}`).toBe(false);
        expect(
          isCodexProcess(makePaneInfo({ name: "codex", argv0: "codex", argv: ["codex", "--full-auto", sub] })),
          `direct-flag:${sub}`,
        ).toBe(false);
        expect(
          isCodexProcess(makePaneInfo({ name: "node", argv0: "node", argv: ["node", "/opt/bin/codex", sub] })),
          `node:${sub}`,
        ).toBe(false);
        expect(
          isCodexProcess(makePaneInfo({ name: "node", argv0: "node", argv: ["node", "--no-warnings", "/opt/bin/codex", "--json", sub] })),
          `node-flag:${sub}`,
        ).toBe(false);
      }
      // Interactive subcommands & case mismatch pass.
      expect(isCodexProcess(makePaneInfo({ name: "codex", argv0: "codex", argv: ["codex", "resume", "abc"] }))).toBe(true);
      expect(isCodexProcess(makePaneInfo({ name: "node", argv0: "node", argv: ["node", "/opt/bin/codex", "resume", "abc"] }))).toBe(true);
      expect(isCodexProcess(makePaneInfo({ name: "codex", argv0: "codex", argv: ["codex", "EXEC"] }))).toBe(true);
      // Documented quirk: naive first-non-flag scan sees "gpt-5" instead of "exec".
      expect(isCodexProcess(makePaneInfo({ name: "codex", argv0: "codex", argv: ["codex", "-m", "gpt-5", "exec"] }))).toBe(true);
      expect(
        isCodexProcess(makePaneInfo({ name: "node", argv0: "node", argv: ["node", "/opt/bin/codex", "-m", "gpt-5", "exec"] })),
      ).toBe(true);
    });

    it("agy rejects 'acp' as first non-flag arg, case-sensitive, with documented flag-with-value quirk", () => {
      expect(isAgyProcess(makePaneInfo({ name: "agy", argv0: "agy", argv: ["agy", "acp"] }))).toBe(false);
      expect(isAgyProcess(makePaneInfo({ name: "agy", argv0: "agy", argv: ["agy", "--verbose", "acp"] }))).toBe(false);
      expect(isAgyProcess(makePaneInfo({ name: "agy", argv0: "agy", argv: ["agy", "--conversation", "abc"] }))).toBe(true);
      expect(isAgyProcess(makePaneInfo({ name: "agy", argv0: "agy", argv: ["agy", "ACP"] }))).toBe(true);
      // Documented quirk: naive first-non-flag scan sees "dev" instead of "acp".
      expect(isAgyProcess(makePaneInfo({ name: "agy", argv0: "agy", argv: ["agy", "--profile", "dev", "acp"] }))).toBe(true);
    });

    it("pi rejects exact '--mode' token on Node branch only (direct branch and '--mode=rpc' currently pass)", () => {
      expect(
        isPiProcess(makePaneInfo({ name: "node", argv0: "node", argv: ["node", "/opt/bin/pi", "--mode", "rpc"] })),
      ).toBe(false);
      // Checked across all of process.argv, not just after script.
      expect(
        isPiProcess(makePaneInfo({ name: "node", argv0: "node", argv: ["node", "--mode", "/opt/bin/pi"] })),
      ).toBe(false);
      // Documented quirk: direct binary match returns true before checking `--mode`.
      expect(isPiProcess(makePaneInfo({ name: "pi", argv0: "pi", argv: ["pi", "--mode", "rpc"] }))).toBe(true);
      expect(isPiProcess(makePaneInfo({ name: "node", argv0: "pi", argv: ["pi", "--mode", "rpc"] }))).toBe(true);
      // Documented quirk: `--mode=rpc` is not matched by `argv.includes("--mode")`.
      expect(
        isPiProcess(makePaneInfo({ name: "node", argv0: "node", argv: ["node", "/opt/bin/pi", "--mode=rpc"] })),
      ).toBe(true);
    });

    it("claude has no subcommand or flag exclusions", () => {
      expect(isClaudeProcess(makePaneInfo({ name: "claude", argv0: "claude", argv: ["claude", "exec"] }))).toBe(true);
      expect(isClaudeProcess(makePaneInfo({ name: "claude", argv0: "claude", argv: ["claude", "acp"] }))).toBe(true);
      expect(
        isClaudeProcess(makePaneInfo({ name: "node", argv0: "node", argv: ["node", "/opt/bin/claude", "--mode", "rpc"] })),
      ).toBe(true);
    });
  });

  describe("missing or empty argv (no cmdline fallback)", () => {
    it("allows direct binary matches when argv is undefined, null, or empty", () => {
      for (const argv of [undefined, null, [] as string[]]) {
        expect(isClaudeProcess(makePaneInfo({ name: "claude", argv0: "claude", argv }))).toBe(true);
        expect(isCodexProcess(makePaneInfo({ name: "codex", argv0: "codex", argv, cmdline: "codex exec" }))).toBe(true);
        expect(isAgyProcess(makePaneInfo({ name: "agy", argv0: "agy", argv, cmdline: "agy acp" }))).toBe(true);
        expect(isPiProcess(makePaneInfo({ name: "pi", argv0: "pi", argv }))).toBe(true);
      }
    });

    it("rejects interpreter and version-only-comm matches when argv is missing/empty even if cmdline matches", () => {
      for (const argv of [undefined, null, [] as string[]]) {
        expect(
          isClaudeProcess(
            makePaneInfo({ name: "node", argv0: "node", argv, cmdline: "node /opt/bin/claude" }),
          ),
        ).toBe(false);
        expect(
          isClaudeProcess(
            makePaneInfo({
              name: "2.1.337",
              argv0: "2.1.337",
              argv,
              cmdline: "/home/u/.local/share/claude/versions/2.1.337",
            }),
          ),
        ).toBe(false);
        expect(
          isCodexProcess(
            makePaneInfo({ name: "node", argv0: "node", argv, cmdline: "node /opt/bin/codex" }),
          ),
        ).toBe(false);
        expect(
          isPiProcess(
            makePaneInfo({ name: "node", argv0: "node", argv, cmdline: "node /opt/bin/pi" }),
          ),
        ).toBe(false);
      }
    });
  });
});
