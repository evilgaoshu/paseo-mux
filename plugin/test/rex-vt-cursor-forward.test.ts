import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dispatchBackendRequest } from "../server/backend/pane-backend.js";
import { PaneReadResultSchema } from "../server/backend/protocol.js";
import { expandCursorForward, MAX_CURSOR_FORWARD_SPACES, stripAnsi } from "../server/backend/shell-quote.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { hasClaudePanelMarker } from "../server/harness/claude/panel-markers.js";
import { hasCodexPanelMarker } from "../server/harness/codex/panel-markers.js";
import { normalizeDrawnCursor } from "../server/harness/prompt-guard-observe.js";
import { parseInputBox } from "../server/harness/prompt-guard-parsers.js";
import { classifyPostEnterScreen } from "../server/harness/tui-prompt-post-enter.js";
import type { InputTarget, PromptDeliveryContext } from "../server/harness/types.js";
import { createRexClient } from "../server/rex/client.js";

const REX_VT_STATUS_PANEL = [
  "\u001b[0m\u001b[1mSettings\u001b[1C\u001b[0m\u001b[1m\u001b[38;2;0;0;0m\u001b[48;2;177;185;249m Status \u001b[0m  Config   Usage\u001b[3CStats",
  "",
  " \u001b[1C\u001b[0m\u001b[38;2;168;168;168mVersion:\u001b[0m                    2.1.353",
  " \u001b[1C\u001b[0m\u001b[38;2;168;168;168mSession ID:\u001b[0m                 d4b1fede-fcf7-41a3-b4bd-09fd5478e714",
  "\u001b[2C\u001b[0m\u001b[38;2;168;168;168mModel:\u001b[22C\u001b[0msonnet",
].join("\n");

const REX_VT_CLAUDE_DRAFT = [
  "\u001b[0m\u001b[38;2;136;136;136m────────────────────────────────────────────────────────────────────────────────\u001b[0m",
  "❯\u00a0explain\u001b[1Cthe\u001b[1Ctarget\u001b[1Cfile\u001b[1Cto\u001b[1Cme\u001b[0m\u001b[7m \u001b[0m",
  "\u001b[0m\u001b[38;2;136;136;136m────────────────────────────────────────────────────────────────────────────────\u001b[0m",
  "\u001b[2C\u001b[0m\u001b[38;2;255;193;7m⏵⏵ auto mode on\u001b[0m\u001b[38;2;168;168;168m (shift+tab to cycle)\u001b[0m",
].join("\n");

const REX_VT_CODEX_DRAFT = [
  "\u001b[0m\u001b[38;2;136;136;136m────────────────────────────────────────────────────────────────────────────────\u001b[0m",
  "› explain\u001b[1Cthe\u001b[1Ctarget\u001b[1Cfile\u001b[1Cto\u001b[1Cme\u001b[0m",
  "\u001b[0m\u001b[38;2;136;136;136m────────────────────────────────────────────────────────────────────────────────\u001b[0m",
  "  gpt-5 · 100% left · /repo",
].join("\n");

function createSingleBlockRexHarness(options: {
  dir: string;
  vtScreen: string;
  textScreen?: string;
  formatRpcSupported?: boolean;
}) {
  const calls: string[][] = [];
  const client = createRexClient({
    home: options.dir,
    hookStateDir: join(options.dir, "rex-hooks"),
    env: {},
    localCacheTtlMs: 0,
    promptEnterDelayMs: 0,
    readProcArgv: async () => ["claude"],
    readProcTty: async () => "/dev/pts/4",
    execRex: async (args) => {
      calls.push([...args]);
      const rest = args[0] === "--autostart=false" ? args.slice(1) : args;
      const json = (value: unknown) => ({ stdout: JSON.stringify(value), stderr: "" });
      if (rest[0] === "version") return json({ rex_version: "1.0.1" });
      if (rest[0] === "ls") return json({ sessions: [{ session_id: "session:s-1", label: "Work" }] });
      if (rest[0] === "window" && rest[1] === "ls") {
        return json({ windows: [{ window_id: "window:w-1", label: "Main", active: true, focused_block_id: "block:b-1" }] });
      }
      if (rest[0] === "block" && rest[1] === "ls") {
        return json({
          blocks: [{ block_id: "block:b-1", window_id: "window:w-1", creator_name: "com.superlogical.terminal", label: "claude", focused: true }],
        });
      }
      if (rest[0] === "block" && rest[1] === "call") {
        const method = rest[rest.indexOf("-b") + 2];
        const argRaw = rest[rest.indexOf("-b") + 3];
        if (method === "pwd") return json("file://host/repo");
        if (method === "title") return json({ title: "claude" });
        if (method === "size") return json({ columns: 80, rows: 24 });
        if (method === "program_status") return json({ records: [{ app: "claude-code", state: "idle" }] });
        if (method === "process") {
          return json({
            child: { pid: 4000, name: "zsh" },
            foreground: { pid: 4100, name: "claude", argv0: "claude", cwd: "/repo" },
          });
        }
        if (method === "format") {
          if (options.formatRpcSupported === false) {
            throw new Error("format unsupported");
          }
          const parsed = argRaw ? (JSON.parse(argRaw) as { format?: string }) : {};
          const content = parsed.format === "vt" ? options.vtScreen : (options.textScreen ?? "plain text screen");
          return json({ content, eof: true });
        }
      }
      if (rest[0] === "capture") {
        const isVt = rest.includes("--format=vt");
        return { stdout: isVt ? options.vtScreen : (options.textScreen ?? "plain text screen"), stderr: "" };
      }
      return json({});
    },
  });
  return { client, calls };
}

describe("expandCursorForward", () => {
  it("expands omitted, zero, and positive CSI CUF counts while preserving SGR, OSC, and other CSI sequences", () => {
    expect(expandCursorForward("a\u001b[Cb")).toBe("a b");
    expect(expandCursorForward("a\u001b[0Cb")).toBe("a b");
    expect(expandCursorForward("Usage\u001b[3CStats")).toBe("Usage   Stats");
    expect(
      expandCursorForward("\u001b[32mTrust\u001b[1Cthis\u001b[1Cfolder?\u001b[0m\u001b]8;;https://example.com\u001b\\link\u001b]8;;\u001b\\"),
    ).toBe("\u001b[32mTrust this folder?\u001b[0m\u001b]8;;https://example.com\u001b\\link\u001b]8;;\u001b\\");
    // Non-CUF CSI sequences (with parameters/private prefix or different final byte) remain untouched.
    expect(expandCursorForward("x\u001b[1;2Cy\u001b[?5Cz\u001b[3Dw")).toBe("x\u001b[1;2Cy\u001b[?5Cz\u001b[3Dw");
  });

  it("caps excessive or malformed CUF counts to avoid memory blowup", () => {
    expect(expandCursorForward("a\u001b[999999999Cb")).toBe(`a${" ".repeat(MAX_CURSOR_FORWARD_SPACES)}b`);
    expect(expandCursorForward(`a\u001b[${"9".repeat(400)}Cb`)).toBe(`a${" ".repeat(MAX_CURSOR_FORWARD_SPACES)}b`);
    expect(expandCursorForward("a\u001b[50Cb", 8)).toBe(`a${" ".repeat(8)}b`);
  });
});

describe("RexClient VT cursor-forward space expansion", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "rex-vt-cuf-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("expands ESC[nC on both format RPC and capture --format=vt fallback while leaving --format=text untouched", async () => {
    for (const formatRpcSupported of [true, false]) {
      const { client } = createSingleBlockRexHarness({
        dir,
        vtScreen: "\u001b[1mUsage\u001b[3CStats\u001b[0m\nTrust\u001b[1Cthis\u001b[1Cfolder?",
        textScreen: "Usage   Stats\nTrust this folder?\u001b[2C",
        formatRpcSupported,
      });
      try {
        const vt = PaneReadResultSchema.parse(
          await client.request("pane.read", { pane_id: "rex:block:b-1", source: "visible", strip_ansi: false }),
        );
        expect(vt.read.text).toBe("\u001b[1mUsage   Stats\u001b[0m\nTrust this folder?");
        expect(stripAnsi(vt.read.text)).toBe("Usage   Stats\nTrust this folder?");

        // Default text path (`--format=text`) stays on stripAnsi without CUF expansion.
        const text = PaneReadResultSchema.parse(
          await client.request("pane.read", { pane_id: "rex:block:b-1", source: "visible", strip_ansi: true }),
        );
        expect(text.read.text).toBe("Usage   Stats\nTrust this folder?");
      } finally {
        client.dispose();
      }
    }
  });

  it("rejects prompts with terminal_panel_open and zero writes when a Claude panel uses Rex VT CUF gaps", async () => {
    const { client, calls } = createSingleBlockRexHarness({
      dir,
      vtScreen: REX_VT_STATUS_PANEL,
    });
    try {
      const target: InputTarget & { instanceId: string; paneId: string; terminalId: string } = {
        pid: 4100,
        ref: null,
        instanceId: "4100@1",
        paneId: "rex:block:b-1",
        terminalId: "rex:block:b-1",
        agentKind: "claude",
      };
      const ctx: PromptDeliveryContext = {
        request: (method, params, opts) => dispatchBackendRequest(client, "rex", method, params, opts),
        capabilities: () => client.capabilities(),
        signal: new AbortController().signal,
        delivery: "auto",
        promptSettleMs: 10,
      };

      const preCheck = await claudeAdapter.checkPromptInput!(target, "hello from paseo", ctx);
      expect(preCheck).toMatchObject({ type: "rejected", reason: "terminal_panel_open" });

      calls.length = 0;
      const submitted = await claudeAdapter.submitPrompt(target, "hello from paseo", ctx);
      expect(submitted).toMatchObject({ type: "rejected", reason: "terminal_panel_open" });

      const writeCalls = calls.filter(
        (argv) => argv.includes("send") || argv.includes("send-key") || argv.includes("block.event"),
      );
      expect(writeCalls).toEqual([]);
    } finally {
      client.dispose();
    }
  });

  it("preserves word spaces in unsubmitted drafts so post-Enter verification reports still_present", async () => {
    const cases = [
      {
        name: "claude",
        harness: "claude" as const,
        vtScreen: REX_VT_CLAUDE_DRAFT,
        drawnCursor: true,
        detectPanelMarker: hasClaudePanelMarker,
      },
      {
        name: "codex",
        harness: "codex" as const,
        vtScreen: REX_VT_CODEX_DRAFT,
        drawnCursor: false,
        detectPanelMarker: hasCodexPanelMarker,
      },
    ];

    for (const tc of cases) {
      const { client } = createSingleBlockRexHarness({ dir, vtScreen: tc.vtScreen });
      try {
        const read = PaneReadResultSchema.parse(
          await client.request("pane.read", { pane_id: "rex:block:b-1", source: "visible", strip_ansi: false }),
        );
        const styled = tc.drawnCursor ? normalizeDrawnCursor(read.read.text) : read.read.text;
        expect(parseInputBox(tc.harness, styled), tc.name).toMatchObject({
          kind: "draft",
          text: "explain the target file to me",
        });
        expect(
          classifyPostEnterScreen(read.read.text, {
            harness: tc.harness,
            text: "explain the target file to me",
            drawnCursor: tc.drawnCursor,
            detectPanelMarker: tc.detectPanelMarker,
          }),
          tc.name,
        ).toBe("still_present");
      } finally {
        client.dispose();
      }
    }
  });
});
