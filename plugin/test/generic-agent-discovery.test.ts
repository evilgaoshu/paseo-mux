import { describe, expect, it, vi } from "vitest";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { getDefaultAgentProbes } from "../server/backend/agent-probes.js";
import type { AgentInfo, PaneProcessInfo, PaneProcessInfoProcess } from "../server/backend/protocol.js";
import { genericAdapter } from "../server/harness/generic/adapter.js";
import { GENERIC_AGENT_PROBES } from "../server/harness/generic/probes.js";
import { createResolver } from "../server/harness/resolve.js";
import { buildAgentProbeTable, harnesses } from "../server/harness/registry.js";
import { detectHcAgentKind, type HcTerminal } from "../server/herdr-core/parse.js";
import { createMuxProvider } from "../server/provider.js";
import { detectRexAgentKind } from "../server/rex/block-inspect.js";
import { capabilitiesFor } from "../server/session-types.js";
import { detectTmuxAgentKind, detectTmuxScreenStatus } from "../server/tmux/detect.js";
import { harnessBadgeSpec, LAUNCHABLE_AGENTS } from "../client/helpers.js";
import { rowActions } from "../client/helpers-row-actions.js";
import { muxOverviewRpc } from "../shared/rpc.js";
import { FakeBackend } from "./fake-backend.js";
import { registerSocketRpcs } from "./support/socket-backend.js";

function makeProc(
  proc: Partial<PaneProcessInfoProcess> & { name: string },
  overrides: Partial<PaneProcessInfo> = {},
): PaneProcessInfo {
  const pid = proc.pid ?? 200;
  const argv = proc.argv === undefined ? [proc.argv0 ?? proc.name] : proc.argv;
  const argv0 = proc.argv0 === undefined ? (argv?.[0] ?? proc.name) : proc.argv0;
  return {
    pane_id: "tmux:%1",
    shell_pid: 100,
    foreground_process_group_id: pid,
    tty: "/dev/pts/1",
    foreground_processes: [
      {
        pid,
        name: proc.name,
        argv0,
        argv,
        cmdline: proc.cmdline ?? (argv ? argv.join(" ") : null),
        cwd: proc.cwd ?? "/repo",
      },
    ],
    ...overrides,
  };
}

function makeHcTerm(proc: PaneProcessInfo, statusApp?: string): HcTerminal {
  const fg = proc.foreground_processes[0];
  return {
    address: "t-generic",
    pid: proc.shell_pid ?? 100,
    cwd: "/repo",
    state: "running",
    reported: Boolean(statusApp),
    labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
    ...(statusApp ? { status: { app: statusApp, state: "idle" } } : {}),
    foreground: fg
      ? {
          pid: fg.pid,
          name: fg.name,
          argv: fg.argv ?? [fg.argv0 ?? fg.name],
          cwd: fg.cwd ?? "/repo",
        }
      : null,
  };
}

function detectAllBackends(proc: PaneProcessInfo, statusApp?: string) {
  const probes = getDefaultAgentProbes();
  return {
    tmux: detectTmuxAgentKind(proc, probes),
    herdrCore: detectHcAgentKind(makeHcTerm(proc, statusApp), proc, probes),
    rex: detectRexAgentKind(proc, statusApp, probes),
  };
}

describe("generic CLI agent discovery across tmux, herdr-core, and rex (#248)", () => {
  it("exposes an explicit allowlist of generic probes wired through genericAdapter and buildAgentProbeTable", () => {
    expect(GENERIC_AGENT_PROBES.map((probe) => probe.kind)).toEqual(["omp", "opencode", "gemini", "aider"]);
    expect(genericAdapter.processProbes).toBe(GENERIC_AGENT_PROBES);

    // Dedicated adapters always take precedence over generic processProbes even if ordered differently.
    const table = buildAgentProbeTable([genericAdapter, ...harnesses.filter((a) => a !== genericAdapter)]);
    expect(table.entries.slice(0, 4).map((e) => e.kind)).toEqual(["pi", "claude", "codex", "agy"]);
    expect(table.entries.slice(4).map((e) => e.kind)).toEqual(["omp", "opencode", "gemini", "aider"]);
  });

  it("detects interactive omp across all 3 backends (direct binary, bun/node wrapper, @oh-my-pi package)", () => {
    const validOmpProcs: Array<[string, PaneProcessInfo]> = [
      ["direct omp", makeProc({ name: "omp", argv: ["omp"] })],
      ["full path omp", makeProc({ name: "omp", argv: ["/opt/homebrew/bin/omp", "--continue"] })],
      ["bun process titled omp", makeProc({ name: "bun", argv0: "omp", argv: ["omp", "--model", "claude-sonnet-4"] })],
      ["omp.exe", makeProc({ name: "omp.exe", argv: ["C:\\bin\\omp.exe"] })],
      ["name-only fallback when argv0 empty", makeProc({ name: "omp", argv0: null, argv: null })],
      ["bun launching ~/.bun/bin/omp", makeProc({ name: "bun", argv: ["/opt/homebrew/bin/bun", "/Users/u/.bun/bin/omp"] })],
      ["bun with --smol launching omp", makeProc({ name: "bun", argv: ["bun", "--smol", "/Users/u/.bun/bin/omp", "-c"] })],
      ["node launching /usr/local/bin/omp", makeProc({ name: "node", argv: ["node", "/usr/local/bin/omp"] })],
      [
        "node -r dotenv launching omp",
        makeProc({ name: "node", argv: ["node", "-r", "dotenv/config", "/usr/local/bin/omp"] }),
      ],
      [
        "node launching @oh-my-pi/pi-coding-agent (must NOT be misclassified as pi)",
        makeProc({
          name: "node",
          argv: ["node", "/Users/u/node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js"],
        }),
      ],
      [
        "bun launching @oh-my-pi/pi-coding-agent",
        makeProc({
          name: "bun",
          argv: ["bun", "/Users/u/.bun/install/global/node_modules/@oh-my-pi/pi-coding-agent/dist/cli.ts"],
        }),
      ],
    ];

    for (const [label, proc] of validOmpProcs) {
      expect(detectAllBackends(proc), label).toEqual({
        tmux: "omp",
        herdrCore: "omp",
        rex: "omp",
      });
    }

    // Official Pi package still resolves to dedicated `pi`, never `omp`.
    expect(
      detectAllBackends(
        makeProc({
          name: "node",
          argv: ["node", "/Users/u/node_modules/@mariozechner/pi-coding-agent/dist/cli.js"],
        }),
      ),
    ).toEqual({ tmux: "pi", herdrCore: "pi", rex: "pi" });
  });

  it("detects interactive opencode, gemini, and aider across all 3 backends", () => {
    const cases: Array<[string, string, PaneProcessInfo]> = [
      ["opencode bare", "opencode", makeProc({ name: "opencode", argv: ["opencode"] })],
      ["opencode with project dir", "opencode", makeProc({ name: "opencode", argv: ["/usr/local/bin/opencode", "."] })],
      [
        "opencode attach TUI",
        "opencode",
        makeProc({ name: "opencode", argv: ["opencode", "attach", "http://localhost:4096"] }),
      ],
      [
        "bun launching opencode",
        "opencode",
        makeProc({ name: "bun", argv: ["bun", "/Users/u/.bun/bin/opencode", "-c"] }),
      ],
      [
        "node launching opencode-ai package",
        "opencode",
        makeProc({ name: "node", argv: ["node", "/opt/node_modules/opencode-ai/bin/opencode.js"] }),
      ],
      ["gemini bare", "gemini", makeProc({ name: "gemini", argv: ["gemini", "-m", "gemini-2.5-pro"] })],
      [
        "node launching @google/gemini-cli",
        "gemini",
        makeProc({ name: "node", argv: ["node", "/usr/lib/node_modules/@google/gemini-cli/dist/index.js"] }),
      ],
      ["aider bare", "aider", makeProc({ name: "aider", argv: ["aider", "--model", "sonnet"] })],
      ["python3 -m aider", "aider", makeProc({ name: "python3", argv: ["python3", "-m", "aider", "--model", "sonnet"] })],
      [
        "python3.12 launching venv aider",
        "aider",
        makeProc({ name: "python3.12", argv: ["/venv/bin/python3.12", "/venv/bin/aider"] }),
      ],
      [
        "python3 launching aider/__main__.py",
        "aider",
        makeProc({ name: "python3", argv: ["python3", "/venv/lib/python3.12/site-packages/aider/__main__.py"] }),
      ],
    ];

    for (const [label, expected, proc] of cases) {
      expect(detectAllBackends(proc), label).toEqual({
        tmux: expected,
        herdrCore: expected,
        rex: expected,
      });
    }
  });

  it("rejects non-interactive invocations, editors, shells, REPLs, similarly named scripts, and unrelated paths", () => {
    const rejected: Array<[string, PaneProcessInfo]> = [
      // Unrelated programs referencing omp / opencode in args or directory names
      ["cat omp.txt", makeProc({ name: "cat", argv: ["cat", "omp.txt"] })],
      ["vim .../omp/...", makeProc({ name: "vim", argv: ["vim", "/Users/u/projects/omp/index.ts"] })],
      ["nvim opencode", makeProc({ name: "nvim", argv: ["nvim", "/Users/u/opencode/README.md"] })],
      ["less opencode.log", makeProc({ name: "less", argv: ["less", "opencode.log"] })],
      ["bash omp-helper.sh", makeProc({ name: "bash", argv: ["bash", "/tmp/omp-helper.sh"] })],
      ["sh -c echo omp", makeProc({ name: "sh", argv: ["sh", "-c", "echo omp"] })],
      ["plain zsh", makeProc({ name: "zsh", argv: ["-zsh"] })],
      ["spoofed comm with vim argv0", makeProc({ name: "omp", argv0: "/usr/bin/vim", argv: ["/usr/bin/vim", "notes.md"] })],
      ["similarly named binary my-omp", makeProc({ name: "my-omp", argv: ["my-omp"] })],
      ["similarly named binary omp.sh", makeProc({ name: "omp.sh", argv: ["./omp.sh"] })],
      ["similarly named binary opencode-helper", makeProc({ name: "opencode-helper", argv: ["opencode-helper"] })],
      // Arbitrary unknown programs must remain unattachable
      ["htop", makeProc({ name: "htop", argv: ["htop"] })],
      ["bare node REPL", makeProc({ name: "node", argv: ["node"] })],
      ["bare bun REPL", makeProc({ name: "bun", argv: ["bun"] })],
      ["bare python3 REPL", makeProc({ name: "python3", argv: ["python3"] })],
      ["unknown custom binary", makeProc({ name: "my-custom-tui", argv: ["my-custom-tui"] })],
      // Runtime inline-eval & subcommand traps
      ["node -e omp", makeProc({ name: "node", argv: ["node", "-e", "omp"] })],
      ["node --eval=omp", makeProc({ name: "node", argv: ["node", "--eval=omp"] })],
      ["node -p omp", makeProc({ name: "node", argv: ["node", "-p", "omp"] })],
      ["bun -e omp", makeProc({ name: "bun", argv: ["bun", "-e", "omp"] })],
      ["bun test omp", makeProc({ name: "bun", argv: ["bun", "test", "omp"] })],
      ["bun run omp", makeProc({ name: "bun", argv: ["bun", "run", "omp"] })],
      ["node /work/omp/server.js", makeProc({ name: "node", argv: ["node", "/work/omp/server.js"] })],
      ["node /tmp/my-omp.js", makeProc({ name: "node", argv: ["node", "/tmp/my-omp.js"] })],
      ["node omp.txt", makeProc({ name: "node", argv: ["node", "omp.txt"] })],
      ["bun /work/opencode/index.ts", makeProc({ name: "bun", argv: ["bun", "/work/opencode/index.ts"] })],
      ["python3 -c aider", makeProc({ name: "python3", argv: ["python3", "-c", "aider"] })],
      ["python3 -caider", makeProc({ name: "python3", argv: ["python3", "-caider"] })],
      ["python3 -m http.server", makeProc({ name: "python3", argv: ["python3", "-m", "http.server"] })],
      ["python3 /work/aider/app.py", makeProc({ name: "python3", argv: ["python3", "/work/aider/app.py"] })],
      // Non-interactive flags & subcommands on allowlisted binaries
      ["omp --version", makeProc({ name: "omp", argv: ["omp", "--version"] })],
      ["omp -v", makeProc({ name: "omp", argv: ["omp", "-v"] })],
      ["omp --help", makeProc({ name: "omp", argv: ["omp", "--help"] })],
      ["omp -h", makeProc({ name: "omp", argv: ["omp", "-h"] })],
      ["omp -p prompt", makeProc({ name: "omp", argv: ["omp", "-p", "hello"] })],
      ["omp --print", makeProc({ name: "omp", argv: ["omp", "--print", "hello"] })],
      ["omp --mode rpc", makeProc({ name: "omp", argv: ["omp", "--mode", "rpc"] })],
      ["omp --mode=json", makeProc({ name: "omp", argv: ["omp", "--mode=json"] })],
      ["omp update", makeProc({ name: "omp", argv: ["omp", "update"] })],
      ["omp --model claude update", makeProc({ name: "omp", argv: ["omp", "--model", "claude", "update"] })],
      ["bun omp --version", makeProc({ name: "bun", argv: ["bun", "/Users/u/.bun/bin/omp", "--version"] })],
      ["opencode --version", makeProc({ name: "opencode", argv: ["opencode", "--version"] })],
      ["opencode run", makeProc({ name: "opencode", argv: ["opencode", "run", "fix tests"] })],
      [
        "opencode --model foo run",
        makeProc({ name: "opencode", argv: ["opencode", "--model", "openai/gpt-5", "run", "fix tests"] }),
      ],
      ["opencode serve", makeProc({ name: "opencode", argv: ["opencode", "serve", "--port", "4096"] })],
      ["opencode web", makeProc({ name: "opencode", argv: ["opencode", "web"] })],
      ["opencode acp", makeProc({ name: "opencode", argv: ["opencode", "acp"] })],
      ["gemini -p", makeProc({ name: "gemini", argv: ["gemini", "-p", "explain"] })],
      ["gemini --prompt=x", makeProc({ name: "gemini", argv: ["gemini", "--prompt=explain"] })],
      ["gemini mcp", makeProc({ name: "gemini", argv: ["gemini", "mcp", "list"] })],
      ["aider -m one-shot", makeProc({ name: "aider", argv: ["aider", "-m", "fix lint"] })],
      ["aider --message=x", makeProc({ name: "aider", argv: ["aider", "--message=fix lint"] })],
      ["python3 -m aider --version", makeProc({ name: "python3", argv: ["python3", "-m", "aider", "--version"] })],
      // Non-leader PID / null pgid
      ["non-leader omp", makeProc({ pid: 201, name: "omp", argv: ["omp"] }, { foreground_process_group_id: 200 })],
      ["null pgid omp", makeProc({ name: "omp", argv: ["omp"] }, { foreground_process_group_id: null })],
    ];

    for (const [label, proc] of rejected) {
      expect(detectAllBackends(proc), label).toEqual({
        tmux: null,
        herdrCore: null,
        rex: null,
      });
    }
  });

  it("normalizes OSC 7501 app hints on herdr-core and rex for allowlisted generic agents behind wrapper shells, while blocking plain shells and unknown apps", () => {
    const wrapperProc = makeProc({ name: "sh", argv: ["sh", "-c", "exec custom-wrapper"] });
    const plainShell = makeProc({ name: "zsh", argv: ["-zsh"] });

    for (const [hint, expected] of [
      ["omp", "omp"],
      ["oh-my-pi", "omp"],
      ["opencode", "opencode"],
      ["open-code", "opencode"],
      ["gemini", "gemini"],
      ["gemini-cli", "gemini"],
      ["aider", "aider"],
    ] as const) {
      const detected = detectAllBackends(wrapperProc, hint);
      expect(detected.herdrCore, `hc:${hint}`).toBe(expected);
      expect(detected.rex, `rex:${hint}`).toBe(expected);
      // tmux has no OSC 7501 channel, so wrapper shell alone stays null.
      expect(detected.tmux, `tmux:${hint}`).toBeNull();

      // Plain interactive shells never trust stale OSC 7501 status.app.
      expect(detectAllBackends(plainShell, hint), `plain:${hint}`).toEqual({
        tmux: null,
        herdrCore: null,
        rex: null,
      });
    }

    // Unknown/forged OSC app hints stay null on all backends.
    for (const unknown of ["vim", "bash", "htop", "forged-app"]) {
      expect(detectAllBackends(wrapperProc, unknown), unknown).toEqual({
        tmux: null,
        herdrCore: null,
        rex: null,
      });
    }
  });

  it("classifies generic tmux screens via wording-independent selection menu, spinner, and idle heuristics", () => {
    expect(detectTmuxScreenStatus("omp", "Run bash?\n❯ 1. Allow once\n  2. Deny")).toBe("blocked");
    expect(detectTmuxScreenStatus("opencode", "⠋ Generating...\nesc to cancel")).toBe("working");
    expect(detectTmuxScreenStatus("omp", "Ready.\n❯ ")).toBe("idle");
  });

  it("routes omp and opencode through mux-generic in overview with Attach chat and NO launch, restart, or approval capabilities", async () => {
    const resolver = createResolver(harnesses);
    expect(resolver.select("omp")).toBe(genericAdapter);
    expect(resolver.select("opencode")).toBe(genericAdapter);

    // No launch, restart, steer, or approval capabilities on genericAdapter.
    expect(LAUNCHABLE_AGENTS.map((a) => a.id)).toEqual(["agy", "claude", "codex", "pi"]);
    expect(genericAdapter.launch).toBeUndefined();
    expect(genericAdapter.resumeArgs).toBeUndefined();
    expect(genericAdapter.snapshotApprovals).toBeUndefined();
    expect(genericAdapter.resolveApproval).toBeUndefined();
    expect(capabilitiesFor(genericAdapter)).not.toContain("permission");
    expect(capabilitiesFor(genericAdapter)).not.toContain("prompt.steer");

    // Provider keeps persisted id `mux-generic` and refuses direct creation without `muxBind`.
    const provider = createMuxProvider(genericAdapter, async () => "/tmp/unused.sock");
    expect(provider.id).toBe("mux-generic");
    const conn = await provider.connect({
      versions: [1],
      capabilities: ["session.list", "session.persistence", "prompt.message", "permission"],
    });
    try {
      expect(conn.capabilities).not.toContain("permission");
      const events: ProviderEvent[] = [];
      conn.onEvent((event) => events.push(event));
      await conn.send({
        type: "session.open",
        requestId: "open-1",
        sessionId: "s-1",
        history: "skip",
        config: { cwd: "/work", env: { PASEO_AGENT_ID: "a1" }, mcpServers: {}, settings: {}, persist: true },
      });
      await vi.waitFor(() => {
        expect(events).toContainEqual(
          expect.objectContaining({
            type: "request.failed",
            requestId: "open-1",
            error: expect.objectContaining({
              message: expect.stringContaining("Generic agents can't be started from Paseo"),
            }),
          }),
        );
      });
    } finally {
      await conn.close();
    }

    // Overview lists detected omp and opencode panes as attachable generic agents with canRestart: false.
    const fake = await FakeBackend.create();
    let stop: (() => void) | undefined;
    try {
      const makeAgent = (id: string, kind: string): AgentInfo => ({
        terminal_id: `tmux:${id}`,
        pane_id: `tmux:${id}`,
        name: kind,
        agent: kind,
        title: kind,
        terminal_title: kind,
        terminal_title_stripped: kind,
        display_agent: kind,
        agent_status: "idle",
        screen_detection_skipped: false,
        state_labels: {},
        tokens: {},
        agent_session: null,
        workspace_id: "tmux:ws:$0",
        tab_id: "tmux:tab:@0",
        focused: true,
        launch_pending: false,
        interactive_ready: true,
        state_change_seq: 1,
        completion_seq: null,
        cwd: "/work",
        foreground_cwd: "/work",
        revision: 1,
      });

      fake.reply("workspace.list", {
        type: "workspace_list",
        workspaces: [{ workspace_id: "tmux:ws:$0", number: 1, label: "work", focused: true, agent_status: "idle" }],
      });
      fake.reply("tab.list", {
        type: "tab_list",
        tabs: [{ tab_id: "tmux:tab:@0", workspace_id: "tmux:ws:$0", number: 1, label: "main", focused: true, agent_status: "idle" }],
      });
      fake.reply("pane.list", {
        type: "pane_list",
        panes: [
          {
            pane_id: "tmux:%1",
            terminal_id: "tmux:%1",
            workspace_id: "tmux:ws:$0",
            tab_id: "tmux:tab:@0",
            focused: true,
            cwd: "/work",
            agent: "omp",
            agent_status: "idle",
            revision: 1,
          },
          {
            pane_id: "tmux:%2",
            terminal_id: "tmux:%2",
            workspace_id: "tmux:ws:$0",
            tab_id: "tmux:tab:@0",
            focused: false,
            cwd: "/work",
            agent: "opencode",
            agent_status: "idle",
            revision: 1,
          },
        ],
      });
      fake.reply("agent.list", {
        type: "agent_list",
        agents: [makeAgent("%1", "omp"), makeAgent("%2", "opencode")],
      });

      const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
      stop = registerSocketRpcs(
        { handle: ((c: { name: string }, h: (i: unknown, x: unknown) => Promise<unknown>) => { handlers.set(c.name, h); }) as never },
        {
          socketPath: fake.socketPath,
          readSettings: async () => ({ piEnabled: true }),
          connect: async () => ({ version: "0.9.3" }),
          harnesses,
          paseoUsageGuard: async () => ({ configPath: "/tmp/config.json", usageEnabled: false, safe: true, warning: null }),
        },
      );

      const overview = muxOverviewRpc.output.parse(
        await handlers.get("mux.overview")!(
          {},
          { paseo: { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }) } } },
        ),
      );
      const rows = overview.workspaces[0]!.tabs[0]!.agents;
      expect(rows).toHaveLength(2);
      for (const [idx, kind] of (["omp", "opencode"] as const).entries()) {
        const row = rows[idx]!;
        expect(row).toMatchObject({
          kind,
          plain: false,
          harness: "Generic",
          provider: "mux-generic",
          canRestart: false,
        });
        expect(rowActions(row, { canNavigate: true })).toMatchObject({
          openAgent: "bind",
          restart: false,
        });
        expect(harnessBadgeSpec(row)).toMatchObject({
          id: "generic",
          label: kind,
          provider: kind,
        });
      }
    } finally {
      stop?.();
      await fake.close();
    }
  });
});
