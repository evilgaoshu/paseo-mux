import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { encodeClaudeCwd } from "../server/harness/claude/paths.js";
import { harnesses } from "../server/harness/registry.js";
import type { HarnessAdapter, TranscriptLocator } from "../server/harness/types.js";
import { makeFakeAdapter } from "./fake-harness.js";
import { runHarnessContractTests, type HarnessContractSpec } from "./support/harness-contract.js";

const j = (value: unknown) => JSON.stringify(value);

const CLAUDE_SESSION_ID = "12345678-1234-4123-8123-1234567890ab";
const CODEX_SESSION_ID = "01a236f5-d757-7942-b0d8-da27ca53d755";
const AGY_SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const PI_SESSION_ID = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";

const HARNESS_CONTRACT_SPECS: Readonly<Record<string, HarnessContractSpec>> = {
  claude: {
    occupant: {
      validLeaders: [
        { name: "claude", argv0: "claude", argv: ["claude"] },
        { name: "claude-code", argv0: "claude-code", argv: ["claude-code"] },
        { name: "2.1.337", argv0: "/home/u/.local/share/claude/versions/2.1.337" },
        { name: "node", argv0: "node", argv: ["node", "/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js"] },
        { name: "bun", argv0: "bun", argv: ["bun", "/opt/bin/claude"] },
      ],
      invalidLeaders: [
        { name: "node", argv0: "node", argv: ["node", "/x/server.js"] },
        { name: "codex", argv0: "codex", argv: ["codex"] },
        { name: "agy", argv0: "agy", argv: ["agy"] },
        { name: "pi", argv0: "pi", argv: ["pi"] },
      ],
    },
    pathSafety: {
      validTranscriptPath: ({ home, cwd, sessionId }) =>
        join(home, ".claude", "projects", encodeClaudeCwd(cwd), `${sessionId}.jsonl`),
      resolveSessionFileConfinesPathRef: true,
      resolveTranscriptConfinesToRoots: true,
      sampleValidContent: `${j({
        type: "user",
        uuid: "u-secret",
        parentUuid: null,
        timestamp: "2026-10-01T10:00:01.000Z",
        message: { role: "user", content: "secret content" },
      })}\n`,
    },
    resumeArgs: {
      validCases: [
        {
          label: "valid session id",
          ref: { kind: "id", value: CLAUDE_SESSION_ID },
          expectedArgs: ["--resume", CLAUDE_SESSION_ID],
        },
      ],
      extraInvalidRefs: [
        { kind: "path", value: "/home/u/.claude/projects/x/session.jsonl" },
        { kind: "id", value: "abc" },
      ],
    },
    incrementalTranscript: {
      prepare: async ({ home, cwd }) => {
        const filePath = join(home, ".claude", "projects", encodeClaudeCwd(cwd), `${CLAUDE_SESSION_ID}.jsonl`);
        return {
          filePath,
          locator: {
            path: filePath,
            nativeSessionKey: CLAUDE_SESSION_ID,
            ref: { kind: "id", value: CLAUDE_SESSION_ID },
            cwd,
            pathContext: { home, env: {} },
            resolved: true,
          } as TranscriptLocator,
        };
      },
      turn1Lines: [
        j({
          type: "user",
          uuid: "u1",
          parentUuid: null,
          timestamp: "2026-10-01T10:00:01.000Z",
          message: { role: "user", content: "Hello turn 1" },
        }),
        j({
          type: "assistant",
          uuid: "a1",
          parentUuid: "u1",
          timestamp: "2026-10-01T10:00:02.000Z",
          message: {
            id: "m1",
            model: "claude-sonnet-4-6",
            role: "assistant",
            content: [{ type: "text", text: "Reply turn 1" }],
            stop_reason: "end_turn",
          },
        }),
      ],
      turn2Lines: [
        j({
          type: "user",
          uuid: "u2",
          parentUuid: "a1",
          timestamp: "2026-10-01T10:00:03.000Z",
          message: { role: "user", content: "Hello turn 2" },
        }),
        j({
          type: "assistant",
          uuid: "a2",
          parentUuid: "u2",
          timestamp: "2026-10-01T10:00:04.000Z",
          message: {
            id: "m2",
            model: "claude-sonnet-4-6",
            role: "assistant",
            content: [{ type: "text", text: "Reply turn 2" }],
            stop_reason: "end_turn",
          },
        }),
      ],
      replacementLines: [
        j({
          type: "user",
          uuid: "u-new",
          parentUuid: null,
          timestamp: "2026-10-01T10:05:01.000Z",
          message: { role: "user", content: "Fresh session" },
        }),
      ],
    },
    commandScanning: {
      expectedBuiltins: ["compact", "plan", "review"],
      commandRootDir: ({ cwd }) => join(cwd, ".claude", "commands"),
      skillRootDir: ({ cwd }) => join(cwd, ".claude", "skills"),
      maxCommandDepth: 4,
      maxCommandFiles: 200,
    },
  },

  codex: {
    occupant: {
      validLeaders: [
        { name: "codex", argv0: "codex", argv: ["codex"] },
        { name: "codex", argv0: "/home/u/.local/bin/codex", argv: ["codex", "resume", "abc"] },
        { name: "node", argv0: "node", argv: ["node", "/usr/lib/node_modules/@openai/codex/bin/codex.js"] },
      ],
      invalidLeaders: [
        { name: "codex", argv0: "codex", argv: ["codex", "app-server"] },
        { name: "codex", argv0: "codex", argv: ["codex", "exec", "hi"] },
        { name: "codex", argv0: "codex", argv: ["codex", "mcp-server"] },
        { name: "node", argv0: "node", argv: ["node", "/opt/bin/codex", "review"] },
        { name: "claude", argv0: "claude", argv: ["claude"] },
      ],
    },
    pathSafety: {
      validTranscriptPath: ({ home, sessionId }) =>
        join(home, ".codex", "sessions", "2026", "10", "01", `rollout-2026-10-01T10-00-00-${sessionId}.jsonl`),
      resolveSessionFileConfinesPathRef: true,
      resolveTranscriptConfinesToRoots: true,
      sampleValidContent: `${j({
        type: "event_msg",
        timestamp: "2026-10-01T10:00:01.000Z",
        payload: { type: "user_message", message: "secret content" },
      })}\n`,
    },
    resumeArgs: {
      validCases: [
        {
          label: "valid session id",
          ref: { kind: "id", value: CODEX_SESSION_ID },
          expectedArgs: ["resume", CODEX_SESSION_ID],
        },
      ],
      extraInvalidRefs: [
        { kind: "path", value: "/home/u/.codex/sessions/rollout.jsonl" },
        { kind: "id", value: "abc" },
      ],
    },
    incrementalTranscript: {
      prepare: async ({ home }) => {
        const filePath = join(
          home,
          ".codex",
          "sessions",
          "2026",
          "10",
          "01",
          `rollout-2026-10-01T10-00-00-${CODEX_SESSION_ID}.jsonl`,
        );
        return {
          filePath,
          locator: {
            path: filePath,
            nativeSessionKey: CODEX_SESSION_ID,
            sessionId: CODEX_SESSION_ID,
            pathContext: { home, env: {} },
          } as TranscriptLocator,
        };
      },
      turn1Lines: [
        j({ type: "session_meta", timestamp: "2026-10-01T10:00:00.000Z", payload: { id: CODEX_SESSION_ID } }),
        j({ type: "event_msg", timestamp: "2026-10-01T10:00:01.000Z", payload: { type: "task_started", turn_id: "t1" } }),
        j({ type: "event_msg", timestamp: "2026-10-01T10:00:01.100Z", payload: { type: "user_message", message: "Hello turn 1" } }),
        j({ type: "event_msg", timestamp: "2026-10-01T10:00:02.000Z", payload: { type: "agent_message", message: "Reply turn 1" } }),
        j({ type: "event_msg", timestamp: "2026-10-01T10:00:02.100Z", payload: { type: "task_complete", turn_id: "t1" } }),
      ],
      turn2Lines: [
        j({ type: "event_msg", timestamp: "2026-10-01T10:00:03.000Z", payload: { type: "task_started", turn_id: "t2" } }),
        j({ type: "event_msg", timestamp: "2026-10-01T10:00:03.100Z", payload: { type: "user_message", message: "Hello turn 2" } }),
        j({ type: "event_msg", timestamp: "2026-10-01T10:00:04.000Z", payload: { type: "agent_message", message: "Reply turn 2" } }),
        j({ type: "event_msg", timestamp: "2026-10-01T10:00:04.100Z", payload: { type: "task_complete", turn_id: "t2" } }),
      ],
      replacementLines: [
        j({ type: "session_meta", timestamp: "2026-10-01T10:05:00.000Z", payload: { id: CODEX_SESSION_ID } }),
        j({ type: "event_msg", timestamp: "2026-10-01T10:05:01.000Z", payload: { type: "task_started", turn_id: "t-fresh" } }),
      ],
    },
    commandScanning: {
      expectedBuiltins: ["compact", "review", "plan"],
      commandRootDir: ({ home }) => join(home, ".codex", "prompts"),
      skillRootDir: ({ cwd }) => join(cwd, ".agents", "skills"),
      maxCommandDepth: 3,
      maxCommandFiles: 128,
    },
  },

  agy: {
    occupant: {
      validLeaders: [
        { name: "agy", argv0: "agy", argv: ["agy"] },
        { name: "antigravity-cli", argv0: "antigravity-cli", argv: ["antigravity-cli", "--conversation", "abc"] },
      ],
      invalidLeaders: [
        { name: "agy", argv0: "agy", argv: ["agy", "acp"] },
        { name: "node", argv0: "node", argv: ["node", "/usr/local/bin/agy"] },
        { name: "claude", argv0: "claude", argv: ["claude"] },
      ],
    },
    pathSafety: {
      validTranscriptPath: ({ home, sessionId }) =>
        join(home, ".gemini", "antigravity-cli", "brain", sessionId, ".system_generated", "logs", "transcript_full.jsonl"),
      resolveSessionFileConfinesPathRef: true,
      resolveTranscriptConfinesToRoots: true,
      sampleValidContent: `${j({
        step_index: 0,
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-10-01T10:00:01.000Z",
        content: "secret content",
      })}\n`,
      makeSymlinkLocator: (symlinkPath, { home, sessionId }) =>
        ({
          path: symlinkPath,
          nativeSessionKey: sessionId,
          agyRef: { kind: "path", value: symlinkPath },
          agyHost: { home, env: {} },
        }) as TranscriptLocator,
    },
    resumeArgs: {
      validCases: [
        {
          label: "valid conversation id",
          ref: { kind: "id", value: AGY_SESSION_ID },
          expectedArgs: ["--conversation", AGY_SESSION_ID],
        },
        {
          label: "valid brain transcript path",
          ref: {
            kind: "path",
            value: `/home/u/.gemini/antigravity-cli/brain/${AGY_SESSION_ID}/.system_generated/logs/transcript_full.jsonl`,
          },
          expectedArgs: ["--conversation", AGY_SESSION_ID],
        },
      ],
      extraInvalidRefs: [{ kind: "path", value: "/home/u/.gemini/antigravity-cli/brain/not-a-brain.jsonl" }],
    },
    incrementalTranscript: {
      prepare: async ({ home }) => {
        const filePath = join(
          home,
          ".gemini",
          "antigravity-cli",
          "brain",
          AGY_SESSION_ID,
          ".system_generated",
          "logs",
          "transcript_full.jsonl",
        );
        return {
          filePath,
          locator: {
            path: filePath,
            nativeSessionKey: AGY_SESSION_ID,
            agyRef: { kind: "id", value: AGY_SESSION_ID },
            agyHost: { home, env: {} },
          } as TranscriptLocator,
        };
      },
      turn1Lines: [
        j({
          step_index: 0,
          type: "USER_INPUT",
          status: "DONE",
          created_at: "2026-10-01T10:00:01.000Z",
          content: "Hello turn 1",
        }),
        j({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-10-01T10:00:02.000Z",
          model: "gemini-3-pro-high",
          content: "Reply turn 1",
          tool_calls: [],
        }),
      ],
      turn2Lines: [
        j({
          step_index: 2,
          type: "USER_INPUT",
          status: "DONE",
          created_at: "2026-10-01T10:00:03.000Z",
          content: "Hello turn 2",
        }),
        j({
          step_index: 3,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-10-01T10:00:04.000Z",
          model: "gemini-3-pro-high",
          content: "Reply turn 2",
          tool_calls: [],
        }),
      ],
      replacementLines: [
        j({
          step_index: 0,
          type: "ERROR_MESSAGE",
          status: "ERROR",
          created_at: "2026-10-01T10:05:01.000Z",
          error: "Fresh replacement session",
        }),
      ],
    },
    commandScanning: {
      expectedBuiltins: ["plan", "compact", "swarm"],
      commandRootDir: ({ cwd }) => join(cwd, ".agent", "workflows"),
      skillRootDir: ({ cwd }) => join(cwd, ".agents", "skills"),
      maxCommandDepth: 0,
      maxCommandFiles: 200,
    },
  },

  pi: {
    occupant: {
      validLeaders: [
        { name: "pi", argv0: "pi", argv: ["pi"] },
        { name: "node", argv0: "pi" },
        { name: "node", argv0: "node", argv: ["node", "/opt/bin/pi"] },
        { name: "node", argv0: "node", argv: ["node", "/x/pi-coding-agent/dist/cli.js"] },
      ],
      invalidLeaders: [
        { name: "node", argv0: "node", argv: ["node", "/opt/bin/pi", "--mode", "rpc"] },
        { name: "node", argv0: "node", argv: ["node", "/x/server.js"] },
        { name: "claude", argv0: "claude", argv: ["claude"] },
      ],
    },
    pathSafety: {
      validTranscriptPath: ({ home, cwd, sessionId }) =>
        join(
          home,
          ".pi",
          "agent",
          "sessions",
          `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`,
          `${sessionId}.jsonl`,
        ),
      // Pi's `resolveSessionFile` delegates `kind: "path"` confinement to `TranscriptSummaryCache` + `sessionRoots`,
      // while `resolveTranscript` enforces `normalizePiSessionPath` + `safePathState` (no symlinks anywhere in path).
      resolveSessionFileConfinesPathRef: false,
      resolveTranscriptConfinesToRoots: false,
      sampleValidContent: [
        j({ type: "session", version: 3, id: "contract-symlink-1234", timestamp: "2026-10-01T10:00:00.000Z", cwd: "/workspace/contract" }),
        j({
          type: "message",
          id: "00000001",
          parentId: null,
          timestamp: "2026-10-01T10:00:01.000Z",
          message: { role: "user", timestamp: 1790848801000, content: [{ type: "text", text: "secret content" }] },
        }),
      ].join("\n") + "\n",
    },
    resumeArgs: {
      validCases: [
        {
          label: "valid session id",
          ref: { kind: "id", value: PI_SESSION_ID },
          expectedArgs: ["--session", PI_SESSION_ID],
        },
        {
          label: "valid absolute session path",
          ref: { kind: "path", value: "/tmp/pi-session.jsonl" },
          expectedArgs: ["--session", "/tmp/pi-session.jsonl"],
        },
      ],
      extraInvalidRefs: [{ kind: "id", value: "short" }],
    },
    incrementalTranscript: {
      prepare: async ({ home, cwd }) => {
        const filePath = join(
          home,
          ".pi",
          "agent",
          "sessions",
          `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`,
          `${PI_SESSION_ID}.jsonl`,
        );
        return {
          filePath,
          locator: {
            path: filePath,
            nativeSessionKey: PI_SESSION_ID,
            expectedSessionId: PI_SESSION_ID,
            pathContext: { cwd, home, env: {} },
          } as TranscriptLocator,
        };
      },
      turn1Lines: [
        j({ type: "session", version: 3, id: PI_SESSION_ID, timestamp: "2026-10-01T10:00:00.000Z", cwd: "/workspace/contract" }),
        j({
          type: "message",
          id: "00000001",
          parentId: null,
          timestamp: "2026-10-01T10:00:01.000Z",
          message: { role: "user", timestamp: 1790848801000, content: [{ type: "text", text: "Hello turn 1" }] },
        }),
        j({
          type: "message",
          id: "00000002",
          parentId: "00000001",
          timestamp: "2026-10-01T10:00:02.000Z",
          message: {
            role: "assistant",
            timestamp: 1790848802000,
            provider: "example",
            model: "demo",
            stopReason: "stop",
            content: [{ type: "text", text: "Reply turn 1" }],
          },
        }),
      ],
      turn2Lines: [
        j({
          type: "message",
          id: "00000003",
          parentId: "00000002",
          timestamp: "2026-10-01T10:00:03.000Z",
          message: { role: "user", timestamp: 1790848803000, content: [{ type: "text", text: "Hello turn 2" }] },
        }),
        j({
          type: "message",
          id: "00000004",
          parentId: "00000003",
          timestamp: "2026-10-01T10:00:04.000Z",
          message: {
            role: "assistant",
            timestamp: 1790848804000,
            provider: "example",
            model: "demo",
            stopReason: "stop",
            content: [{ type: "text", text: "Reply turn 2" }],
          },
        }),
      ],
      replacementLines: [
        j({ type: "session", version: 3, id: PI_SESSION_ID, timestamp: "2026-10-01T10:05:00.000Z", cwd: "/workspace/contract" }),
        j({
          type: "message",
          id: "99990001",
          parentId: null,
          timestamp: "2026-10-01T10:05:01.000Z",
          message: { role: "user", timestamp: 1790849101000, content: [{ type: "text", text: "Fresh session" }] },
        }),
      ],
    },
    commandScanning: {
      expectedBuiltins: ["compact", "tree", "reload"],
      commandRootDir: ({ cwd }) => join(cwd, ".pi", "prompts"),
      skillRootDir: ({ cwd }) => join(cwd, ".pi", "skills"),
      maxCommandDepth: 3,
      maxCommandFiles: 128,
    },
  },

  generic: {
    occupant: {
      validLeaders: [
        { name: "grok", argv0: "grok", argv: ["grok"] },
        { name: "2.1.314", argv0: "claude", argv: ["claude"] },
        { name: "constructor", argv0: null },
      ],
      invalidLeaders: [
        { name: "zsh", argv0: "-zsh", argv: ["-zsh"] },
        { name: "3.1.0", argv0: "/bin/bash" },
        { name: "tmux", argv0: "tmux" },
        { name: "login", argv0: "login" },
      ],
    },
  },
};

describe("harness contract suite guards", () => {
  it("covers every adapter registered in server/harness/registry.ts", () => {
    const registeredIds = harnesses.map((adapter) => adapter.id).sort();
    const coveredIds = Object.keys(HARNESS_CONTRACT_SPECS).sort();
    expect(coveredIds).toEqual(registeredIds);
  });

  it("keeps test/support/harness-contract.ts 100% harness-neutral", async () => {
    const helperPath = fileURLToPath(new URL("./support/harness-contract.ts", import.meta.url));
    const source = await readFile(helperPath, "utf8");
    expect(source).not.toMatch(/(?:^|[^a-z0-9])(?:pi|agy)(?:$|[^a-z0-9])|claude|codex|antigravity/i);
  });

  it("rejects misconfigured specs missing a required capability dimension", () => {
    const baseOccupant: HarnessContractSpec["occupant"] = {
      validLeaders: [{ name: "fake" }],
      invalidLeaders: [{ name: "zsh" }],
    };
    const fake: HarnessAdapter = {
      ...makeFakeAdapter(),
      resumeArgs: (ref) => ["--resume", ref.value],
      listCommands: async () => [],
    };

    expect(() => runHarnessContractTests(fake, { occupant: baseOccupant })).toThrow(/pathSafety/);
    expect(() =>
      runHarnessContractTests(
        { ...fake, binding: "pane", turnEvidence: "status" },
        { occupant: baseOccupant },
      ),
    ).toThrow(/resumeArgs/);
    expect(() =>
      runHarnessContractTests(
        { ...fake, binding: "pane", resumeArgs: undefined, listCommands: undefined },
        { occupant: baseOccupant },
      ),
    ).toThrow(/incrementalTranscript/);
    expect(() =>
      runHarnessContractTests(
        { ...fake, binding: "pane", turnEvidence: "status", resumeArgs: undefined },
        { occupant: baseOccupant },
      ),
    ).toThrow(/commandScanning/);
  });
});

for (const adapter of harnesses) {
  const spec = HARNESS_CONTRACT_SPECS[adapter.id];
  if (!spec) {
    throw new Error(`Missing HARNESS_CONTRACT_SPECS entry for registered adapter "${adapter.id}"`);
  }
  runHarnessContractTests(adapter, spec);
}
