import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAgentProbeTable } from "../server/backend/agent-probes.js";
import {
  clearHookSessionRecord,
  listHookIntegrations,
  readHookSessionRecord,
  resolveHookStateDir,
  sanitizeStrictHookValue,
  writeHookSessionRecord,
} from "../server/backend/hook-store.js";
import type { PaneProcessInfo } from "../server/backend/protocol.js";
import {
  extractSessionRefFromArgv,
  resolveLayeredSessionRef,
  sanitizeSessionId,
  sanitizeSessionPath,
} from "../server/backend/session-ref.js";
import {
  mapAgentExecutable,
  posixQuote,
  posixSingleQuote,
  rollupStatus,
  sanitizeBracketedText,
  stripAnsi,
} from "../server/backend/shell-quote.js";
import { buildAgentProbeTable, harnesses } from "../server/harness/registry.js";
import { createRexClient } from "../server/rex/client.js";
import { createTmuxClient, TMUX_FIELD_SEP } from "../server/tmux/client.js";
import { detectTmuxAgentKind } from "../server/tmux/detect.js";
import { resolveHcSessionRef } from "../server/herdr-core/session-resolve.js";
import { HOOK_PID_ANCESTRY_MARKER, HOOK_SCRIPT_NAME, PI_HOOK_EXT_NAME, TMUX_HOOK_MARKER } from "../shared/persisted-names.js";

function makeProc(overrides: Partial<PaneProcessInfo> = {}): PaneProcessInfo {
  return {
    pane_id: "tmux:%1",
    shell_pid: 10,
    foreground_process_group_id: 20,
    tty: "/dev/pts/1",
    foreground_processes: [
      { pid: 20, name: "custom-cli", argv0: "custom-cli", argv: ["custom-cli"], cmdline: "custom-cli", cwd: "/repo" },
    ],
    ...overrides,
  };
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "backend-neutral-test-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("shared neutral backend modules (#25 F)", () => {
  describe("shell-quote.ts", () => {
    it("quotes safely for POSIX shells (bare-safe vs always-single-quoted)", () => {
      expect(posixQuote("claude")).toBe("claude");
      expect(posixQuote("/repo/path-1_2.ts")).toBe("/repo/path-1_2.ts");
      expect(posixQuote("hello world")).toBe("'hello world'");
      expect(posixQuote("it's")).toBe("'it'\\''s'");

      expect(posixSingleQuote("claude")).toBe("'claude'");
      expect(posixSingleQuote("%2")).toBe("'%2'");
      expect(posixSingleQuote("sess'id")).toBe("'sess'\\''id'");
    });

    it("strips bracketed paste markers, NUL bytes, and ANSI sequences", () => {
      expect(sanitizeBracketedText("a\x1b[200~b\x1b[201~c\0d")).toBe("abcd");
      expect(stripAnsi("\u001b]0;title\u0007\u001b[32mhello\u001b[0m")).toBe("hello");
    });

    it("rolls up agent statuses with blocked > working > done > idle > unknown priority", () => {
      expect(rollupStatus(["idle", "working", "blocked", "done"])).toBe("blocked");
      expect(rollupStatus(["idle", "done", "working"])).toBe("working");
      expect(rollupStatus(["idle", "done", "unknown"])).toBe("done");
      expect(rollupStatus(["unknown", "idle"])).toBe("idle");
      expect(rollupStatus(["unknown"])).toBe("unknown");
      expect(rollupStatus([])).toBe("unknown");
    });

    it("maps agent executables with optional codex --no-daemon and alias handling", () => {
      expect(mapAgentExecutable("claude", ["--model", "sonnet"], { backendLabel: "tmux" })).toEqual([
        "claude",
        "--model",
        "sonnet",
      ]);
      expect(mapAgentExecutable("codex", ["resume", "id1"], { backendLabel: "herdr-core", codexNoDaemon: true })).toEqual([
        "codex",
        "--no-daemon",
        "resume",
        "id1",
      ]);
      expect(
        mapAgentExecutable("codex", ["--no-daemon", "resume", "id1"], { backendLabel: "herdr-core", codexNoDaemon: true }),
      ).toEqual(["codex", "--no-daemon", "resume", "id1"]);
      expect(mapAgentExecutable("Antigravity-CLI", [], { backendLabel: "Rex", allowAliases: true })).toEqual(["agy"]);
      expect(mapAgentExecutable("claude-code", [], { backendLabel: "Rex", allowAliases: true })).toEqual(["claude"]);
      expect(() => mapAgentExecutable("claude-code", [], { backendLabel: "tmux" })).toThrow(
        "Unsupported tmux agent kind: claude-code",
      );
      expect(() => mapAgentExecutable("unknown-cli", [], { backendLabel: "Rex", allowAliases: true })).toThrow(
        "Unsupported Rex agent kind: unknown-cli",
      );
    });
  });

  describe("hook-store.ts", () => {
    it("resolves state dir precedence: explicit > env var > XDG_STATE_HOME > ~/.local/state", () => {
      expect(
        resolveHookStateDir({
          subdir: "tmux-sessions",
          envVar: "PASEO_MUX_TMUX_STATE_DIR",
          explicitDir: "/custom/dir",
          home: "/home/u",
          env: { PASEO_MUX_TMUX_STATE_DIR: "/env/dir", XDG_STATE_HOME: "/xdg" },
        }),
      ).toBe("/custom/dir");
      expect(
        resolveHookStateDir({
          subdir: "rex-sessions",
          envVar: "PASEO_MUX_REX_STATE_DIR",
          explicitDir: "~/rex-override",
          resolveExplicitDir: true,
          home: "/home/u",
          env: {},
        }),
      ).toBe("/home/u/rex-override");
      expect(
        resolveHookStateDir({
          subdir: "hc-sessions",
          envVar: "PASEO_MUX_HC_STATE_DIR",
          home: "/home/u",
          env: { PASEO_MUX_HC_STATE_DIR: "~/hc-custom" },
        }),
      ).toBe("/home/u/hc-custom");
      expect(
        resolveHookStateDir({
          subdir: "hc-sessions",
          envVar: "PASEO_MUX_HC_STATE_DIR",
          home: "/home/u",
          env: { XDG_STATE_HOME: "/var/state" },
        }),
      ).toBe("/var/state/paseo-mux/hc-sessions");
      expect(
        resolveHookStateDir({
          subdir: "tmux-sessions",
          envVar: "PASEO_MUX_TMUX_STATE_DIR",
          home: "/home/u",
          env: {},
        }),
      ).toBe("/home/u/.local/state/paseo-mux/tmux-sessions");
    });

    it("writes atomically (0600), reads with validation, rejects symlinks/oversized files, and clears", async () => {
      const filePath = join(dir, "hooks", "pane-1.json");
      await writeHookSessionRecord({
        filePath,
        payload: { paneId: "%1", agent: "claude", kind: "id", value: "session-1234" },
      });
      expect((await stat(filePath)).mode & 0o777).toBe(0o600);

      expect(
        await readHookSessionRecord({
          filePath,
          idField: "paneId",
          expectedId: "%1",
          sourcePrefix: "tmux",
        }),
      ).toEqual({ source: "tmux:claude", agent: "claude", kind: "id", value: "session-1234" });

      // Reject mismatched ID and mismatched expectedAgent
      expect(
        await readHookSessionRecord({
          filePath,
          idField: "paneId",
          expectedId: "%2",
          sourcePrefix: "tmux",
        }),
      ).toBeNull();
      expect(
        await readHookSessionRecord({
          filePath,
          idField: "paneId",
          expectedId: "%1",
          sourcePrefix: "tmux",
          expectedAgent: "codex",
        }),
      ).toBeNull();

      // Reject strict value violations
      expect(sanitizeStrictHookValue("id", "-bad-flag")).toBeNull();
      expect(sanitizeStrictHookValue("path", "/tmp/../etc/passwd")).toBeNull();
      expect(sanitizeStrictHookValue("path", "/tmp/good.jsonl")).toBe("/tmp/good.jsonl");

      // Reject symlinks
      const linkPath = join(dir, "hooks", "pane-link.json");
      await symlink(filePath, linkPath);
      expect(
        await readHookSessionRecord({
          filePath: linkPath,
          idField: "paneId",
          expectedId: "%1",
          sourcePrefix: "tmux",
        }),
      ).toBeNull();

      await clearHookSessionRecord(filePath);
      expect(
        await readHookSessionRecord({
          filePath,
          idField: "paneId",
          expectedId: "%1",
          sourcePrefix: "tmux",
        }),
      ).toBeNull();
    });

    it("lists hook integrations with neutral label suffixes without string-replace hacks", async () => {
      const fakeHome = join(dir, "home");
      await mkdir(join(fakeHome, ".claude", "hooks"), { recursive: true });
      await mkdir(join(fakeHome, ".pi", "agent", "extensions"), { recursive: true });
      await writeFile(join(fakeHome, ".claude", "hooks", HOOK_SCRIPT_NAME), `# ${TMUX_HOOK_MARKER}\n# ${HOOK_PID_ANCESTRY_MARKER}\n`);
      await writeFile(
        join(fakeHome, ".pi", "agent", "extensions", PI_HOOK_EXT_NAME),
        `// ${TMUX_HOOK_MARKER}\n// ${HOOK_PID_ANCESTRY_MARKER}\n`,
      );

      const hcList = await listHookIntegrations("herdr-core", { home: fakeHome, env: {} });
      expect(hcList.map((i) => i.label)).toEqual([
        "Claude Code (herdr-core)",
        "Codex (herdr-core)",
        "Antigravity CLI (herdr-core)",
        "Pi (herdr-core)",
      ]);
      expect(hcList.find((i) => i.target === "claude")).toMatchObject({ available: true, state: "current" });
      expect(hcList.find((i) => i.target === "codex")).toMatchObject({ available: false, state: "not_installed" });
      expect(hcList.find((i) => i.target === "pi")).toMatchObject({ available: true, state: "current" });

      const rexList = await listHookIntegrations("rex", { home: fakeHome, env: {} });
      expect(rexList.map((i) => i.label)).toEqual([
        "Claude Code (rex)",
        "Codex (rex)",
        "Antigravity CLI (rex)",
        "Pi (rex)",
      ]);
    });
  });

  describe("agent-probes.ts & session-ref.ts", () => {
    it("builds default probe table from harness registry skipping 'any' fallback", () => {
      const table = buildAgentProbeTable(harnesses);
      expect(table.entries.map((e) => e.kind)).toEqual(["pi", "claude", "codex", "agy"]);
      expect(table.mapAppHint("Antigravity-CLI")).toBe("agy");
      expect(table.mapAppHint("claude-code")).toBe("claude");
      expect(table.mapAppHint("opencode")).toBe("opencode");
      expect(table.mapAppHint("   ")).toBeNull();
      expect(table.hasPidSessionReader("claude")).toBe(true);
      expect(table.hasPidSessionReader("agy")).toBe(true);
      expect(table.hasPidSessionReader("pi")).toBe(false);
    });

    it("resolves layered session refs in strict order and honors injected probes + local/remote gating", async () => {
      const customProbes = createAgentProbeTable([
        {
          kind: "claude",
          appHints: ["claude-code"],
          isProcess: (proc) => proc.foreground_processes.some((p) => p.name === "claude"),
          readPidSessionId: async (pid) => (pid === 777 ? "pid-session-777" : null),
          pidStrategy: "pgrp-first",
        },
        {
          kind: "agy",
          isProcess: (proc) => proc.foreground_processes.some((p) => p.name === "agy"),
          readPidSessionId: async (pid) => (pid === 888 ? "pid-session-888" : null),
          pidStrategy: "fg-first",
        },
      ]);

      expect(sanitizeSessionId("valid-id_123")).toBe("valid-id_123");
      expect(sanitizeSessionId("../bad")).toBeNull();
      expect(sanitizeSessionPath("/tmp/a/b.jsonl")).toBe("/tmp/a/b.jsonl");
      expect(sanitizeSessionPath("/tmp/../etc/passwd")).toBeNull();
      expect(extractSessionRefFromArgv("unknown", ["unknown", "--resume", "abc1234"])).toBeNull();

      // Layer 3 uses injected PID reader when local and hook/argv are absent
      expect(
        await resolveLayeredSessionRef({
          agentKind: "claude",
          argvSourcePrefix: "hc",
          pidSourcePrefix: "herdr-core",
          isLocal: true,
          pid: 777,
          probes: customProbes,
        }),
      ).toEqual({
        source: "herdr-core:claude-pid",
        agent: "claude",
        kind: "id",
        value: "pid-session-777",
      });

      // pidStrategy "fg-first" picks foreground_processes[0].pid over foreground_process_group_id
      expect(
        await resolveLayeredSessionRef({
          agentKind: "agy",
          argvSourcePrefix: "tmux",
          isLocal: true,
          proc: makeProc({
            foreground_process_group_id: 999,
            foreground_processes: [{ pid: 888, name: "agy" }],
          }),
          probes: customProbes,
        }),
      ).toEqual({
        source: "tmux:agy-pid",
        agent: "agy",
        kind: "id",
        value: "pid-session-888",
      });

      // Remote pane skips Layer 1 hook and Layer 3 PID reader, and honors fallbackLocalOnly
      let hookCalled = false;
      expect(
        await resolveLayeredSessionRef({
          agentKind: "claude",
          argvSourcePrefix: "hc",
          isLocal: false,
          readHook: async () => {
            hookCalled = true;
            return { source: "hc:claude", agent: "claude", kind: "id", value: "hook-id" };
          },
          pid: 777,
          probes: customProbes,
          readFallback: async () => ({ source: "hc:claude", agent: "claude", kind: "id", value: "fallback-id" }),
          fallbackLocalOnly: true,
        }),
      ).toBeNull();
      expect(hookCalled).toBe(false);

      // Remote pane still runs fallback when fallbackLocalOnly is false (Rex OSC 7577 resume records)
      expect(
        await resolveLayeredSessionRef({
          agentKind: "claude",
          argvSourcePrefix: "rex",
          isLocal: false,
          pid: 777,
          probes: customProbes,
          readFallback: async () => ({ source: "rex:resume:claude", agent: "claude", kind: "id", value: "remote-osc" }),
          fallbackLocalOnly: false,
        }),
      ).toEqual({ source: "rex:resume:claude", agent: "claude", kind: "id", value: "remote-osc" });
    });

    it("supports explicit custom probe table injection across tmux, rex, and herdr-core session resolve", async () => {
      const customProbes = createAgentProbeTable([
        {
          kind: "custom-agent",
          appHints: ["custom-alias"],
          isProcess: (proc) => proc.foreground_processes.some((p) => p.name === "custom-cli"),
          readPidSessionId: async (pid) => (pid === 4242 ? "custom-sess-4242" : null),
        },
      ]);

      // Direct detectTmuxAgentKind with injected probes
      expect(detectTmuxAgentKind(makeProc(), customProbes)).toBe("custom-agent");
      expect(detectTmuxAgentKind(makeProc({ foreground_processes: [{ pid: 20, name: "claude" }] }), customProbes)).toBeNull();

      // TmuxClient with injected probes detects custom-agent & resolves Layer-3 PID session
      const SEP = TMUX_FIELD_SEP;
      const tmux = createTmuxClient({
        probes: customProbes,
        hookStore: { stateDir: join(dir, "tmux-hooks"), home: dir, env: {} },
        execTmux: async (args) => {
          if (args[0] === "list-panes") {
            return {
              stdout: [`%9`, `$0`, `dev`, `@0`, `main`, `0`, `1`, `/repo`, `10`, `/dev/pts/1`, `custom-cli`, `custom`].join(SEP) + "\n",
              stderr: "",
            };
          }
          if (args[0] === "capture-pane") return { stdout: "Ready\n", stderr: "" };
          return { stdout: "", stderr: "" };
        },
        inspectProcess: async () =>
          makeProc({
            pane_id: "tmux:%9",
            foreground_process_group_id: 4242,
            foreground_processes: [{ pid: 4242, name: "custom-cli", argv0: "custom-cli", argv: ["custom-cli"], cwd: "/repo" }],
          }),
      });
      const tmuxAgents = await tmux.agentList();
      expect(tmuxAgents.agents).toHaveLength(1);
      expect(tmuxAgents.agents[0]).toMatchObject({
        agent: "custom-agent",
        agent_session: { source: "tmux:custom-agent-pid", agent: "custom-agent", kind: "id", value: "custom-sess-4242" },
      });

      // RexClient with injected probes maps custom-alias app hint & resolves Layer-3 PID session
      const rex = createRexClient({
        probes: customProbes,
        hookStateDir: join(dir, "rex-hooks"),
        home: dir,
        env: {},
        includeRemoteHosts: false,
        execRex: async (args) => {
          const rest = args[0] === "--autostart=false" ? args.slice(1) : args;
          const cmd = rest[0];
          if (cmd === "ls") {
            return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "work" }] }), stderr: "" };
          }
          if (cmd === "window" && rest[1] === "ls") {
            return {
              stdout: JSON.stringify({
                active_window_id: "window:w-1",
                windows: [{ window_id: "window:w-1", label: "main", focused_block_id: "block:b-1" }],
              }),
              stderr: "",
            };
          }
          if (cmd === "block" && rest[1] === "ls") {
            return {
              stdout: JSON.stringify({
                blocks: [
                  {
                    block_id: "block:b-1",
                    window_id: "window:w-1",
                    creator_name: "com.superlogical.terminal",
                    label: "custom",
                    placement: "placed",
                  },
                ],
              }),
              stderr: "",
            };
          }
          if (cmd === "block" && rest[1] === "call") {
            const method = rest.find((tok) => tok === "process" || tok === "program_status" || tok === "pwd" || tok === "title");
            if (method === "process") {
              return {
                stdout: JSON.stringify({
                  foreground_process_group_id: 4242,
                  foreground_processes: [{ pid: 4242, name: "custom-cli", argv: ["custom-cli"] }],
                }),
                stderr: "",
              };
            }
            if (method === "program_status") {
              return { stdout: JSON.stringify({ app: "custom-alias", state: "idle" }), stderr: "" };
            }
            if (method === "pwd") return { stdout: "/repo\n", stderr: "" };
            if (method === "title") return { stdout: "custom\n", stderr: "" };
          }
          return { stdout: JSON.stringify({}), stderr: "" };
        },
      });
      const rexAgents = await rex.agentList();
      expect(rexAgents.agents).toHaveLength(1);
      expect(rexAgents.agents[0]).toMatchObject({
        agent: "custom-agent",
        agent_session: { source: "rex:custom-agent-pid", agent: "custom-agent", kind: "id", value: "custom-sess-4242" },
      });

      // herdr-core resolveHcSessionRef with injected probes
      const hcRef = await resolveHcSessionRef(
        { address: "t5", agentKind: "custom-agent", foregroundPid: 4242, foregroundArgv: ["custom-cli"] },
        { hookStateDir: join(dir, "hc-hooks"), hcStateDir: join(dir, "hc-state"), probes: customProbes },
      );
      expect(hcRef).toEqual({
        source: "herdr-core:custom-agent-pid",
        agent: "custom-agent",
        kind: "id",
        value: "custom-sess-4242",
      });
    });
  });
});
