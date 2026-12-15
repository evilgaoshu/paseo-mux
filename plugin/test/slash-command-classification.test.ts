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

  it("declares expected built-in effects across all 4 adapters", () => {
    for (const cmd of AGY_BUILTIN_COMMANDS) {
      expect(cmd.effect, `agy built-in ${cmd.name}`).toBe("turn");
    }

    const claudeByName = new Map(CLAUDE_BUILTIN_COMMANDS.map((c) => [c.name, c.effect]));
    expect(claudeByName.get("compact")).toBe("turn");
    expect(claudeByName.get("plan")).toBe("turn");
    expect(claudeByName.get("review")).toBe("turn");
    expect(claudeByName.get("init")).toBe("turn");
    expect(claudeByName.get("pr-comments")).toBe("turn");
    expect(claudeByName.get("security-review")).toBe("turn");
    expect(claudeByName.get("cost")).toBe("local");
    expect(claudeByName.get("context")).toBe("local");
    expect(claudeByName.get("doctor")).toBe("local");
    expect(claudeByName.get("memory")).toBe("panel");

    const codexByName = new Map(CODEX_BUILTIN_COMMANDS.map((c) => [c.name, c.effect]));
    expect(codexByName.get("compact")).toBe("turn");
    expect(codexByName.get("review")).toBe("turn");
    expect(codexByName.get("plan")).toBe("turn");
    expect(codexByName.get("init")).toBe("turn");
    expect(codexByName.get("diff")).toBe("local");
    expect(codexByName.get("status")).toBe("local");
    expect(codexByName.get("mention")).toBe("panel");

    const piByName = new Map(PI_BUILTIN_COMMANDS.map((c) => [c.name, c.effect]));
    expect(piByName.get("compact")).toBe("turn");
    expect(piByName.get("reload")).toBe("local");
    expect(piByName.get("tree")).toBe("panel");
    expect(piByName.get("settings")).toBe("panel");
    expect(piByName.get("scoped-models")).toBe("panel");
  });

  it("classifies shared session, model, resume, unknown, plain text, and path inputs across all 4 adapters", () => {
    for (const adapter of allAdapters) {
      const classify = adapter.classifySlashInput!;
      expect(typeof classify).toBe("function");

      expect(classify("/model"), `${adapter.id} /model`).toBe("panel");
      expect(classify("/model opus"), `${adapter.id} /model opus`).toBe("local");
      expect(classify("/resume"), `${adapter.id} /resume`).toBe("panel");
      expect(classify("/resume abc-123"), `${adapter.id} /resume abc-123`).toBe("session");
      expect(classify("/clear"), `${adapter.id} /clear`).toBe("session");
      expect(classify("/new"), `${adapter.id} /new`).toBe("session");
      expect(classify("/my-custom-thing"), `${adapter.id} unknown`).toBe("unknown");
      expect(classify("/constructor"), `${adapter.id} Object.prototype key`).toBe("unknown");
      expect(classify("/toString"), `${adapter.id} Object.prototype key`).toBe("unknown");

      expect(classify("normal prompt text"), `${adapter.id} normal text`).toBeNull();
      expect(classify("check /model later"), `${adapter.id} mid-text slash`).toBeNull();
      expect(classify("/Users/yue/file.ts"), `${adapter.id} macOS path`).toBeNull();
      expect(classify("/tmp/file.txt"), `${adapter.id} tmp path`).toBeNull();
    }
  });

  it("classifies Antigravity (agy) commands, /swarm board, and discovered skills/workflows", () => {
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

    for (const cmd of ["usage", "config", "settings", "mcp", "agents", "permissions", "hooks", "help", "theme", "memory", "status"]) {
      expect(classify(`/${cmd}`), `agy /${cmd}`).toBe("panel");
    }
    expect(classify("/effort high")).toBe("local");
    expect(classify("/fast")).toBe("local");
    expect(classify("/verbose")).toBe("local");

    for (const cmd of ["plan", "compact", "goal", "grill-me", "boost", "learn", "schedule", "browser", "teamwork"]) {
      expect(classify(`/${cmd} do it`), `agy /${cmd}`).toBe("turn");
    }
    expect(classify("/deploy-flow prod")).toBe("turn");
    expect(classify("/TRIAGE-SKILL issue-42")).toBe("turn");
  });

  it("classifies Claude Code commands, /output-style, and discovered skills/commands", () => {
    const discovered: HarnessCommand[] = [
      ...CLAUDE_BUILTIN_COMMANDS,
      { name: "git:commit", description: "Commit helper", kind: "command", effect: "turn" },
      { name: "bug-triage", description: "Skill", kind: "skill" },
    ];
    const classify = (text: string) => claudeAdapter.classifySlashInput!(text, { discoveredCommands: discovered });

    for (const cmd of ["cost", "context", "doctor", "fast", "vim", "export", "copy"]) {
      expect(classify(`/${cmd}`), `claude /${cmd}`).toBe("local");
    }
    for (const cmd of [
      "memory",
      "config",
      "settings",
      "mcp",
      "agents",
      "permissions",
      "hooks",
      "usage",
      "help",
      "status",
      "theme",
      "tasks",
      "plugin",
      "plugins",
      "rewind",
      "chrome",
      "ide",
      "keybindings",
      "stats",
    ]) {
      expect(classify(`/${cmd}`), `claude /${cmd}`).toBe("panel");
    }
    expect(classify("/output-style")).toBe("panel");
    expect(classify("/output-style concise")).toBe("local");
    expect(classify("/compact focus on tests")).toBe("turn");
    expect(classify("/git:commit")).toBe("turn");
    expect(classify("/BUG-TRIAGE")).toBe("turn");
  });

  it("classifies Codex commands, /mention with vs without args, and discovered skills/prompts", () => {
    const discovered: HarnessCommand[] = [
      ...CODEX_BUILTIN_COMMANDS,
      { name: "ops:deploy", description: "Prompt", kind: "command", effect: "turn" },
      { name: "repo-check", description: "Skill", kind: "skill", effect: "turn" },
    ];
    const classify = (text: string) => codexAdapter.classifySlashInput!(text, { discoveredCommands: discovered });

    expect(classify("/diff")).toBe("local");
    expect(classify("/status")).toBe("local");
    expect(classify("/mention")).toBe("panel");
    expect(classify("/mention src/app.ts")).toBe("turn");
    expect(classify("/approvals")).toBe("panel");
    expect(classify("/approvals auto")).toBe("local");
    expect(classify("/personality")).toBe("panel");
    expect(classify("/personality terse")).toBe("local");

    for (const cmd of ["permissions", "config", "mcp", "agents", "usage", "help", "experimental", "skills", "ps", "theme"]) {
      expect(classify(`/${cmd}`), `codex /${cmd}`).toBe("panel");
    }
    for (const cmd of ["compact", "review", "plan", "init"]) {
      expect(classify(`/${cmd}`), `codex /${cmd}`).toBe("turn");
    }
    expect(classify("/ops:deploy prod")).toBe("turn");
    expect(classify("/REPO-CHECK")).toBe("turn");
  });

  it("classifies Pi commands with case-sensitive matching and slash-containing discovered names", () => {
    const discovered: HarnessCommand[] = [
      ...PI_BUILTIN_COMMANDS,
      { name: "ns/subcmd", description: "Namespaced prompt", kind: "command", effect: "turn" },
      { name: "MySkill", description: "Case-sensitive skill", kind: "skill", effect: "turn" },
    ];
    const classify = (text: string) => piAdapter.classifySlashInput!(text, { discoveredCommands: discovered });

    expect(classify("/reload")).toBe("local");
    expect(classify("/name sprint-1")).toBe("local");
    expect(classify("/export")).toBe("local");
    expect(classify("/copy")).toBe("local");
    expect(classify("/hotkeys")).toBe("local");

    for (const cmd of [
      "tree",
      "settings",
      "scoped-models",
      "config",
      "mcp",
      "agents",
      "permissions",
      "usage",
      "login",
      "logout",
      "fork",
      "share",
      "session",
      "help",
    ]) {
      expect(classify(`/${cmd}`), `pi /${cmd}`).toBe("panel");
    }
    expect(classify("/compact")).toBe("turn");
    expect(classify("/Compact")).toBe("unknown");
    expect(classify("/MODEL")).toBe("unknown");
    expect(classify("/MySkill")).toBe("turn");
    expect(classify("/myskill")).toBe("unknown");
    expect(classify("/ns/subcmd arg")).toBe("turn");
    expect(classify("/NS/subcmd")).toBeNull();
    expect(classify("/Users/yue/file.ts")).toBeNull();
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
