import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { AGY_BUILTIN_COMMANDS } from "../server/harness/agy/commands.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { CLAUDE_BUILTIN_COMMANDS } from "../server/harness/claude/commands.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { CODEX_BUILTIN_COMMANDS } from "../server/harness/codex/commands.js";
import { parseSlashInput } from "../server/harness/kit/slash-classify.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { PI_BUILTIN_COMMANDS } from "../server/harness/pi/commands.js";
import type { HarnessAdapter, HarnessCommand } from "../server/harness/types.js";
import { mockBackendRequest } from "./fake-backend.js";

async function readTuiFixture(relPath: string): Promise<string> {
  const path = fileURLToPath(new URL(`./fixtures/tui/${relPath}`, import.meta.url));
  return readFile(path, "utf8");
}

describe("kit/slash-classify", () => {
  it("contains zero harness names anywhere in source (code, strings, or comments)", async () => {
    const kitPath = fileURLToPath(new URL("../server/harness/kit/slash-classify.ts", import.meta.url));
    const source = await readFile(kitPath, "utf8");
    const forbidden = /(?:^|[^a-z0-9])(?:pi|agy)(?:$|[^a-z0-9])|claude|codex|antigravity/i;
    expect(source).not.toMatch(forbidden);
  });

  it("parses slash inputs cleanly while rejecting plain text, bare slash, and Unix file paths", () => {
    expect(parseSlashInput("  /plan   fix tests  ")).toEqual({ name: "plan", args: "fix tests" });
    expect(parseSlashInput("/swarm\nline two")).toEqual({ name: "swarm", args: "line two" });
    expect(parseSlashInput("/ns:sub-cmd_1")).toEqual({ name: "ns:sub-cmd_1", args: "" });

    expect(parseSlashInput("")).toBeNull();
    expect(parseSlashInput("   ")).toBeNull();
    expect(parseSlashInput("/")).toBeNull();
    expect(parseSlashInput("/   ")).toBeNull();
    expect(parseSlashInput("//comment")).toBeNull();
    expect(parseSlashInput("hello /plan")).toBeNull();
    expect(parseSlashInput("/Users/yue/file.ts")).toBeNull();
    expect(parseSlashInput("/tmp/file.txt")).toBeNull();
    expect(parseSlashInput("/ns/subcmd")).toBeNull();

    expect(parseSlashInput("/ns/subcmd arg", { allowSlashInName: true })).toEqual({
      name: "ns/subcmd",
      args: "arg",
    });
    expect(parseSlashInput("/Users/yue/file.ts", { allowSlashInName: true })).toBeNull();
    expect(parseSlashInput("/tmp/file.txt", { allowSlashInName: true })).toBeNull();
    expect(parseSlashInput("/foo/../bar", { allowSlashInName: true })).toBeNull();
  });
});

describe("per-adapter slash command classification", () => {
  const allAdapters: readonly HarnessAdapter[] = [claudeAdapter, codexAdapter, agyAdapter, piAdapter];

  it("declares expected built-in effects across all 4 adapters and agrees with classifySlashInput", () => {
    const adapterBuiltins: ReadonlyArray<{ adapter: HarnessAdapter; builtins: readonly HarnessCommand[] }> = [
      { adapter: claudeAdapter, builtins: CLAUDE_BUILTIN_COMMANDS },
      { adapter: codexAdapter, builtins: CODEX_BUILTIN_COMMANDS },
      { adapter: agyAdapter, builtins: AGY_BUILTIN_COMMANDS },
      { adapter: piAdapter, builtins: PI_BUILTIN_COMMANDS },
    ];
    for (const { adapter, builtins } of adapterBuiltins) {
      for (const cmd of builtins) {
        expect(cmd.effect, `${adapter.id} built-in ${cmd.name} effect`).toBe(
          adapter.classifySlashInput!(`/${cmd.name}`),
        );
      }
    }

    for (const cmd of AGY_BUILTIN_COMMANDS) {
      expect(cmd.effect, `agy built-in ${cmd.name}`).toBe("turn");
    }
    expect(AGY_BUILTIN_COMMANDS.some((c) => c.name === "status")).toBe(false);

    const claudeByName = new Map(CLAUDE_BUILTIN_COMMANDS.map((c) => [c.name, c.effect]));
    expect(claudeByName.get("compact")).toBe("turn");
    expect(claudeByName.get("plan")).toBe("local");
    expect(claudeByName.get("review")).toBe("turn");
    expect(claudeByName.get("init")).toBe("turn");
    expect(claudeByName.get("pr-comments")).toBe("turn");
    expect(claudeByName.get("security-review")).toBe("turn");
    expect(claudeByName.get("cost")).toBe("panel");
    expect(claudeByName.get("context")).toBe("local");
    expect(claudeByName.get("doctor")).toBe("turn");
    expect(claudeByName.get("memory")).toBe("panel");

    const codexByName = new Map(CODEX_BUILTIN_COMMANDS.map((c) => [c.name, c.effect]));
    expect(codexByName.get("compact")).toBe("turn");
    expect(codexByName.get("review")).toBe("turn");
    expect(codexByName.get("plan")).toBe("local");
    expect(codexByName.get("init")).toBe("turn");
    expect(codexByName.get("diff")).toBe("panel");
    expect(codexByName.get("status")).toBe("panel");
    expect(codexByName.get("mention")).toBe("panel");

    const piByName = new Map(PI_BUILTIN_COMMANDS.map((c) => [c.name, c.effect]));
    expect(piByName.get("compact")).toBe("local");
    expect(piByName.get("reload")).toBe("local");
    expect(piByName.get("tree")).toBe("panel");
    expect(piByName.get("settings")).toBe("panel");
    expect(piByName.get("scoped-models")).toBe("panel");
    expect(piByName.has("clear")).toBe(false);
  });

  it("classifies shared model, resume, unknown, plain text, and path inputs across all 4 adapters", () => {
    for (const adapter of allAdapters) {
      const classify = adapter.classifySlashInput!;
      expect(typeof classify).toBe("function");

      expect(classify("/model"), `${adapter.id} /model`).toBe("panel");
      expect(classify("/model opus"), `${adapter.id} /model opus`).toBe("local");
      expect(classify("/resume"), `${adapter.id} /resume`).toBe("panel");
      expect(classify("/my-custom-thing"), `${adapter.id} unknown`).toBe("unknown");
      expect(classify("/constructor"), `${adapter.id} Object.prototype key`).toBe("unknown");
      expect(classify("/toString"), `${adapter.id} Object.prototype key`).toBe("unknown");

      expect(classify("normal prompt text"), `${adapter.id} normal text`).toBeNull();
      expect(classify("check /model later"), `${adapter.id} mid-text slash`).toBeNull();
      expect(classify("/Users/yue/file.ts"), `${adapter.id} macOS path`).toBeNull();
      expect(classify("/tmp/file.txt"), `${adapter.id} tmp path`).toBeNull();
    }

    // Only the `/goal` that needs the terminal is refused; others may or may not start a turn. Codex's bare one opens a
    // model picker or turns Persistent mode on with 0.178+.
    expect(claudeAdapter.classifySlashInput!("/goal")).toBe("panel");
    for (const args of ["tests pass", "clear", "edit"]) expect(claudeAdapter.classifySlashInput!(`/goal ${args}`)).toBe("unknown");
    for (const args of ["", "  ", " edit", " EDIT"]) expect(codexAdapter.classifySlashInput!(`/goal${args}`)).toBe("panel");
    for (const args of [" ship it", " edit the docs", " clear", " pause", " resume"]) {
      expect(codexAdapter.classifySlashInput!(`/goal${args}`)).toBe("unknown");
    }
    expect(agyAdapter.classifySlashInput!("/goal")).toBe("turn");
    for (const builtins of [CLAUDE_BUILTIN_COMMANDS, CODEX_BUILTIN_COMMANDS]) expect(builtins.map((c) => c.name)).toContain("goal");
    // A skill of that name is not sent as `$goal`.
    const goalSkill: HarnessCommand = { name: "goal", description: "Skill", kind: "skill" };
    expect(codexAdapter.rewritePrompt!("/goal ship it", [goalSkill])).toBeNull();

    // Per-CLI /clear, /new, and /resume <arg> differences verified in observed.json
    expect(claudeAdapter.classifySlashInput!("/clear")).toBe("session");
    expect(claudeAdapter.classifySlashInput!("/new")).toBe("session");
    expect(claudeAdapter.classifySlashInput!("/resume abc-123")).toBe("session");

    expect(codexAdapter.classifySlashInput!("/clear")).toBe("session");
    expect(codexAdapter.classifySlashInput!("/new")).toBe("panel");
    expect(codexAdapter.classifySlashInput!("/resume abc-123")).toBe("session");

    expect(agyAdapter.classifySlashInput!("/clear")).toBe("session");
    expect(agyAdapter.classifySlashInput!("/new")).toBe("session");
    expect(agyAdapter.classifySlashInput!("/resume abc-123")).toBe("session");

    expect(piAdapter.classifySlashInput!("/new")).toBe("session");
    expect(piAdapter.classifySlashInput!("/clear")).toBe("unknown");
    expect(piAdapter.classifySlashInput!("/resume abc-123")).toBe("turn");
  });

  it("classifies Antigravity (agy) commands, /status prefix-trap, /effort, /swarm board, and discovered skills/workflows", () => {
    const discovered: HarnessCommand[] = [
      ...AGY_BUILTIN_COMMANDS,
      { name: "deploy-flow", description: "Workflow", kind: "command", effect: "turn" },
      { name: "triage-skill", description: "Skill", kind: "skill", effect: "turn" },
    ];
    const classify = (text: string) => agyAdapter.classifySlashInput!(text, { discoveredCommands: discovered });

    expect(classify("/swarm board")).toBe("panel");
    expect(classify("/swarm BOARD")).toBe("panel");
    expect(classify("/SWARM board")).toBe("panel");
    expect(classify("/swarm fix tests")).toBe("turn");
    expect(classify("/swarm")).toBe("turn");

    // Prefix-trap: /status is gone from agy 1.5.31, but Enter autocompletes it to /statusline.
    expect(classify("/status")).toBe("panel");
    expect(classify("/STATUS")).toBe("panel");

    for (const cmd of [
      "agents",
      "artifact",
      "changelog",
      "config",
      "context",
      "credits",
      "diff",
      "help",
      "hooks",
      "keybindings",
      "mcp",
      "permissions",
      "plugin",
      "projects",
      "quota",
      "rewind",
      "settings",
      "skills",
      "status",
      "switch",
      "tasks",
      "theme",
      "undo",
      "usage",
    ]) {
      expect(classify(`/${cmd}`), `agy /${cmd}`).toBe("panel");
    }
    expect(classify("/effort")).toBe("panel");
    expect(classify("/effort high")).toBe("local");
    expect(classify("/btw")).toBe("local");
    expect(classify("/btw quick question")).toBe("panel");
    for (const cmd of ["add-dir", "copy", "open", "rename"]) {
      expect(classify(`/${cmd}`), `agy /${cmd}`).toBe("local");
    }
    for (const cmd of ["clear", "new", "fork", "branch"]) {
      expect(classify(`/${cmd}`), `agy /${cmd}`).toBe("session");
    }
    // Removed from agy 1.5.31 without autocomplete hazards -> unknown
    for (const cmd of ["fast", "memory", "verbose"]) {
      expect(classify(`/${cmd}`), `agy removed /${cmd}`).toBe("unknown");
    }

    for (const cmd of ["plan", "compact", "goal", "grill-me", "boost", "learn", "schedule", "browser", "teamwork"]) {
      expect(classify(`/${cmd} do it`), `agy /${cmd}`).toBe("turn");
    }
    expect(classify("/deploy-flow prod")).toBe("turn");
    expect(classify("/TRIAGE-SKILL issue-42")).toBe("turn");
  });

  it("classifies Claude Code commands, argument-dependent rules, and discovered skills/commands", () => {
    const discovered: HarnessCommand[] = [
      ...CLAUDE_BUILTIN_COMMANDS,
      { name: "git:commit", description: "Commit helper", kind: "command", effect: "turn" },
      { name: "bug-triage", description: "Skill", kind: "skill" },
    ];
    const classify = (text: string) => claudeAdapter.classifySlashInput!(text, { discoveredCommands: discovered });

    for (const cmd of [
      "cd",
      "color",
      "context",
      "copy",
      "focus",
      "list-agents",
      "output-style",
      "reload-plugins",
      "reload-skills",
      "rename",
      "tui",
    ]) {
      expect(classify(`/${cmd}`), `claude /${cmd}`).toBe("local");
    }
    for (const cmd of [
      "add-dir",
      "autocompact",
      "changelog",
      "chrome",
      "config",
      "cost",
      "diff",
      "effort",
      "fast",
      "help",
      "hooks",
      "ide",
      "keybindings",
      "mcp",
      "memory",
      "permissions",
      "plugin",
      "plugins",
      "rewind",
      "sandbox",
      "settings",
      "skills",
      "stats",
      "status",
      "tasks",
      "theme",
      "usage",
      "workflows",
    ]) {
      expect(classify(`/${cmd}`), `claude /${cmd}`).toBe("panel");
    }
    expect(classify("/effort low")).toBe("panel");
    expect(classify("/output-style")).toBe("local");
    expect(classify("/output-style concise")).toBe("local");
    expect(classify("/export")).toBe("panel");
    expect(classify("/export transcript.md")).toBe("local");
    expect(classify("/plan")).toBe("local");
    expect(classify("/plan refactor auth")).toBe("turn");
    expect(classify("/btw")).toBe("local");
    expect(classify("/btw quick check")).toBe("panel");
    expect(classify("/branch")).toBe("session");
    expect(classify("/doctor")).toBe("turn");
    expect(classify("/compact focus on tests")).toBe("turn");
    expect(classify("/agents")).toBe("unknown");
    expect(classify("/vim")).toBe("unknown");
    expect(classify("/git:commit")).toBe("turn");
    expect(classify("/BUG-TRIAGE")).toBe("turn");
  });

  it("classifies Codex commands, argument-dependent rules, and discovered skills/prompts", () => {
    const discovered: HarnessCommand[] = [
      ...CODEX_BUILTIN_COMMANDS,
      { name: "ops:deploy", description: "Prompt", kind: "command", effect: "turn" },
      { name: "repo-check", description: "Skill", kind: "skill", effect: "turn" },
    ];
    const classify = (text: string) => codexAdapter.classifySlashInput!(text, { discoveredCommands: discovered });

    for (const cmd of ["approve", "cd", "copy", "fast", "ps", "pwd", "raw", "stop", "vim"]) {
      expect(classify(`/${cmd}`), `codex /${cmd}`).toBe("local");
    }
    expect(classify("/mention")).toBe("panel");
    expect(classify("/mention src/app.ts")).toBe("turn");
    expect(classify("/plan")).toBe("local");
    expect(classify("/plan design cache")).toBe("turn");

    for (const cmd of [
      "agents",
      "archive",
      "btw",
      "config",
      "delete",
      "diff",
      "experimental",
      "export",
      "fork",
      "hooks",
      "keymap",
      "mcp",
      "memories",
      "new",
      "permissions",
      "pets",
      "plugins",
      "presets",
      "rename",
      "side",
      "skills",
      "status",
      "statusline",
      "subagents",
      "theme",
      "title",
      "tui",
      "usage",
      "warnings",
      "worktree",
    ]) {
      expect(classify(`/${cmd}`), `codex /${cmd}`).toBe("panel");
    }
    for (const cmd of ["compact", "review", "init", "recap"]) {
      expect(classify(`/${cmd}`), `codex /${cmd}`).toBe("turn");
    }
    // Removed from codex-cli 0.177.4
    for (const cmd of ["help", "approvals", "personality"]) {
      expect(classify(`/${cmd}`), `codex removed /${cmd}`).toBe("unknown");
    }
    expect(classify("/ops:deploy prod")).toBe("turn");
    expect(classify("/REPO-CHECK")).toBe("turn");
  });

  it("classifies Pi commands with case-sensitive matching, /clear & /resume <arg> fixes, and slash-containing discovered names", () => {
    const discovered: HarnessCommand[] = [
      ...PI_BUILTIN_COMMANDS,
      { name: "ns/subcmd", description: "Namespaced prompt", kind: "command", effect: "turn" },
      { name: "MySkill", description: "Case-sensitive skill", kind: "skill", effect: "turn" },
    ];
    const classify = (text: string) => piAdapter.classifySlashInput!(text, { discoveredCommands: discovered });

    for (const cmd of ["changelog", "copy", "export", "hotkeys", "llama", "name", "reload", "session"]) {
      expect(classify(`/${cmd}`), `pi /${cmd}`).toBe("local");
    }
    expect(classify("/name sprint-1")).toBe("local");
    expect(classify("/thinking")).toBe("panel");
    expect(classify("/thinking low")).toBe("local");
    expect(classify("/import")).toBe("local");
    expect(classify("/import /tmp/session.jsonl")).toBe("session");
    expect(classify("/resume")).toBe("panel");
    expect(classify("/resume some-session-id")).toBe("turn");
    expect(classify("/clone")).toBe("session");
    expect(classify("/new")).toBe("session");

    for (const cmd of ["fork", "login", "logout", "mcp", "scoped-models", "settings", "share", "tree", "trust"]) {
      expect(classify(`/${cmd}`), `pi /${cmd}`).toBe("panel");
    }
    // Not Pi 1.10.0 built-ins (sent verbatim to LLM as prompts) -> unknown, never session/panel
    for (const cmd of ["clear", "config", "agents", "permissions", "usage", "help"]) {
      expect(classify(`/${cmd}`), `pi removed /${cmd}`).toBe("unknown");
    }
    expect(classify("/compact")).toBe("local");
    expect(classify("/Compact")).toBe("unknown");
    expect(classify("/MODEL")).toBe("unknown");
    expect(classify("/MySkill")).toBe("turn");
    expect(classify("/myskill")).toBe("unknown");
    expect(classify("/ns/subcmd arg")).toBe("turn");
    expect(classify("/NS/subcmd")).toBeNull();
    expect(classify("/Users/yue/file.ts")).toBeNull();
  });

  it("matches every executed command in fixtures/slash-effects/observed.json across all 4 CLIs", async () => {
    interface ObservedCommandRow {
      command: string;
      args?: string;
      executed: boolean;
      observed_effect: string;
    }
    interface ObservedCatalog {
      agents: Record<string, { commands: ObservedCommandRow[] }>;
    }

    const observedPath = fileURLToPath(new URL("./fixtures/slash-effects/observed.json", import.meta.url));
    const observed = JSON.parse(await readFile(observedPath, "utf8")) as ObservedCatalog;

    // Deliberate overrides where empty/idle/unauthenticated state observed a looser effect than active state,
    // or where a removed command is a dangerous autocomplete prefix trap.
    const stateDependentOverrides: Record<string, Record<string, { expected: string; reason: string }>> = {
      claude: {
        mcp: { expected: "panel", reason: "local with 0 MCP servers, panel when MCP servers are configured" },
        chrome: { expected: "panel", reason: "prints auth notice under api_key, opens panel under Claude OAuth" },
        branch: { expected: "session", reason: "local error on empty session, branches session when history exists" },
      },
      codex: {
        mcp: { expected: "panel", reason: "kept restrictive as panel for state-dependent MCP view" },
        recap: { expected: "turn", reason: "local notice on empty session, model summary turn when history exists" },
      },
      agy: {
        status: { expected: "panel", reason: "removed from CLI 1.5.31 but Enter autocompletes to /statusline" },
        "swarm board": { expected: "panel", reason: "local with no swarm, opens board panel when a swarm is active" },
        fork: { expected: "session", reason: "local error on empty conversation, branches session when active" },
        branch: { expected: "session", reason: "alias of /fork" },
      },
      pi: {
        fork: { expected: "panel", reason: "local on empty session, panel once messages exist" },
        clone: { expected: "session", reason: "local error on empty unsaved session, clones session when active" },
        compact: { expected: "local", reason: "the input companion would send it to the model as text, so it is typed; the compaction reports working" },
      },
    };

    // Commands verified absent from the CLI popup and safe to drop (zero autocomplete prefix traps).
    const removedCommands: Record<string, readonly string[]> = {
      claude: ["agents", "vim"],
      codex: ["help", "approvals", "personality"],
      agy: ["fast", "memory", "verbose"],
      pi: ["agents", "clear", "config", "help", "permissions", "usage"],
    };

    const byAgent: Record<string, { adapter: HarnessAdapter; builtins: readonly HarnessCommand[] }> = {
      claude: { adapter: claudeAdapter, builtins: CLAUDE_BUILTIN_COMMANDS },
      codex: { adapter: codexAdapter, builtins: CODEX_BUILTIN_COMMANDS },
      agy: { adapter: agyAdapter, builtins: AGY_BUILTIN_COMMANDS },
      pi: { adapter: piAdapter, builtins: PI_BUILTIN_COMMANDS },
    };

    for (const [agentId, entry] of Object.entries(byAgent)) {
      const rows = observed.agents[agentId]?.commands ?? [];
      const executedRows = rows.filter((row) => row.executed);
      expect(executedRows.length, `${agentId} executed rows`).toBeGreaterThan(0);

      const overrides = stateDependentOverrides[agentId] ?? {};
      const removed = new Set(removedCommands[agentId] ?? []);
      const usedOverrides = new Set<string>();
      const observedDifferedFromOverride = new Set<string>();
      const usedRemoved = new Set<string>();

      // Removed commands must not be advertised in *_BUILTIN_COMMANDS.
      for (const name of removed) {
        expect(
          entry.builtins.some((b) => b.name.toLowerCase() === name.toLowerCase()),
          `${agentId} removed /${name} must not appear in built-ins`,
        ).toBe(false);
      }

      for (const row of executedRows) {
        const key = row.args ? `${row.command} ${row.args}` : row.command;
        const input = `/${key}`;
        const actual = entry.adapter.classifySlashInput!(input);

        if (removed.has(row.command)) {
          usedRemoved.add(row.command);
          expect(actual, `${agentId} removed ${input} should classify as unknown`).toBe("unknown");
          continue;
        }

        const override = Object.hasOwn(overrides, key) ? overrides[key] : undefined;
        if (override) {
          usedOverrides.add(key);
          if (row.observed_effect !== override.expected) {
            observedDifferedFromOverride.add(key);
          }
          expect(actual, `${agentId} ${input} (${override.reason})`).toBe(override.expected);
        } else {
          expect(actual, `${agentId} ${input} should match observed.json`).toBe(row.observed_effect);
        }
      }

      // Guard against stale or redundant override / removed entries.
      expect([...usedOverrides].sort(), `${agentId} unused overrides`).toEqual(Object.keys(overrides).sort());
      expect([...observedDifferedFromOverride].sort(), `${agentId} redundant overrides`).toEqual(
        Object.keys(overrides).sort(),
      );
      expect([...usedRemoved].sort(), `${agentId} unused removed entries`).toEqual([...removed].sort());
    }
  });
});

describe("inspectTerminalOverlay", () => {
  const OPEN_PANEL_SCREEN = [
    "╭────────────────────────────────────────────╮",
    "│ Settings                                   │",
    "│ ❯ Theme: Dark                              │",
    "│   Notifications: On                        │",
    "│ Esc to close                               │",
    "╰────────────────────────────────────────────╯",
  ].join("\n");

  function paneReadRequest(screen: string | Error) {
    return mockBackendRequest(async (method) => {
      expect(method).toBe("pane.read");
      if (screen instanceof Error) throw screen;
      return { type: "pane_read", read: { pane_id: "pane-1", text: screen } };
    });
  }

  const target = { paneId: "pane-1", terminalId: "term-1" };

  it("claude: returns closed on real idle fixture, open on panel screen, and unknown on failed read or abort", async () => {
    const idleScreen = await readTuiFixture("claude/input-placeholder.screen.txt");
    const ac = new AbortController();

    expect(
      await claudeAdapter.inspectTerminalOverlay!(target, {
        request: paneReadRequest(idleScreen),
        signal: ac.signal,
      }),
    ).toBe("closed");

    expect(
      await claudeAdapter.inspectTerminalOverlay!(target, {
        request: paneReadRequest(OPEN_PANEL_SCREEN),
        signal: ac.signal,
      }),
    ).toBe("open");

    expect(
      await claudeAdapter.inspectTerminalOverlay!(target, {
        request: paneReadRequest(new Error("pane_read_timeout")),
        signal: ac.signal,
      }),
    ).toBe("unknown");

    ac.abort();
    expect(
      await claudeAdapter.inspectTerminalOverlay!(target, {
        request: paneReadRequest(idleScreen),
        signal: ac.signal,
      }),
    ).toBe("unknown");
  });

  it("codex: returns closed on real idle fixture, open on panel screen, and unknown on failed read", async () => {
    const idleScreen = await readTuiFixture("codex/input-placeholder.screen.txt");
    const ac = new AbortController();

    expect(
      await codexAdapter.inspectTerminalOverlay!(target, {
        request: paneReadRequest(idleScreen),
        signal: ac.signal,
      }),
    ).toBe("closed");

    expect(
      await codexAdapter.inspectTerminalOverlay!(target, {
        request: paneReadRequest(OPEN_PANEL_SCREEN),
        signal: ac.signal,
      }),
    ).toBe("open");

    expect(
      await codexAdapter.inspectTerminalOverlay!(target, {
        request: paneReadRequest(new Error("pane_gone")),
        signal: ac.signal,
      }),
    ).toBe("unknown");
  });

  it("agy: returns closed on real idle fixture, open on panel screen, and unknown on failed read", async () => {
    const idleScreen = await readTuiFixture("agy/idle-ansi.screen.txt");
    const ac = new AbortController();

    expect(
      await agyAdapter.inspectTerminalOverlay!(target, {
        request: paneReadRequest(idleScreen),
        signal: ac.signal,
      }),
    ).toBe("closed");

    expect(
      await agyAdapter.inspectTerminalOverlay!(target, {
        request: paneReadRequest(OPEN_PANEL_SCREEN),
        signal: ac.signal,
      }),
    ).toBe("open");

    expect(
      await agyAdapter.inspectTerminalOverlay!(target, {
        request: paneReadRequest(new Error("backend_error")),
        signal: ac.signal,
      }),
    ).toBe("unknown");
  });

  it("pi: falls back to pane.read when companion is absent; returns closed on real idle fixture and unknown on unreadable/panel screen", async () => {
    const idleScreen = await readTuiFixture("pi/idle.screen.txt");
    const ac = new AbortController();

    expect(
      await piAdapter.inspectTerminalOverlay!(target, {
        request: paneReadRequest(idleScreen),
        signal: ac.signal,
      }),
    ).toBe("closed");

    expect(
      await piAdapter.inspectTerminalOverlay!(target, {
        request: paneReadRequest(OPEN_PANEL_SCREEN),
        signal: ac.signal,
      }),
    ).toBe("unknown");

    expect(
      await piAdapter.inspectTerminalOverlay!(target, {
        request: paneReadRequest(new Error("read_failed")),
        signal: ac.signal,
      }),
    ).toBe("unknown");
  });
});
