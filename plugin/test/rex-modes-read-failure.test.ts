import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashGuardedScreen } from "../server/backend/guarded-write.js";
import { createRexClient } from "../server/rex/client.js";

const PANE = "rex:block:b-1";
const PRIMARY = { screen: "primary", modes: [] };
const ALTERNATE = { screen: "alternate", modes: [] };

const timedOut = () => Object.assign(new Error("Command failed: rex block call modes"), { killed: true, stderr: "" });
/** `rex block call` failure carrying `stderr`, as `execFile` reports it. */
const cliError = (stderr: string) =>
  Object.assign(new Error(`Command failed: rex block call modes\n${stderr}`), { code: 1, stderr });

describe("Rex alternate-screen guard when the modes read fails", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pmx-rex-modes-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** A Rex server with one idle shell block whose `modes` calls answer from `replies`, the last one repeating. */
  function shellClient(replies: Array<unknown>) {
    const sends: string[] = [];
    let modesReads = 0;
    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "hooks"),
      env: {},
      readProcArgv: async () => ["/bin/sh"],
      execRex: async (args) => {
        const rest = args.filter((arg) => arg !== "--autostart=false");
        const json = (value: unknown) => ({ stdout: JSON.stringify(value), stderr: "" });
        if (rest[0] === "ls") return json({ sessions: [{ session_id: "session:s-1", label: "work" }] });
        if (rest[0] === "window") return json({ windows: [{ window_id: "window:w-1", focused_block_id: "block:b-1" }] });
        if (rest[0] === "block" && rest[1] === "ls") {
          return json({ blocks: [{ block_id: "block:b-1", window_id: "window:w-1", creator_name: "com.superlogical.terminal" }] });
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest[rest.indexOf("-b") + 2];
          if (method === "process") {
            return json({ child: { pid: 6000, name: "sh" }, foreground: { pid: 6000, name: "sh", argv0: "/bin/sh" } });
          }
          if (method === "input_mode") return json({ echo: true, canonical: true, signals: true });
          if (method === "modes") {
            const reply = replies[Math.min(modesReads++, replies.length - 1)];
            if (reply instanceof Error) throw reply;
            return json(reply);
          }
        }
        if (rest[0] === "send") sends.push(rest.join(" "));
        return json({});
      },
    });
    return { client, sends, modesReads: () => modesReads };
  }

  const start = (client: ReturnType<typeof createRexClient>) =>
    client.startAgent({ paneId: PANE, kind: "codex", name: "cx", expectedPid: 6000 });

  it.each([
    ["the read timed out", timedOut()],
    ["the server is unreachable", cliError("Error: server unreachable")],
  ])("agent.start writes nothing when %s", async (_label, error) => {
    const { client, sends } = shellClient([error]);
    try {
      await expect(start(client)).rejects.toMatchObject({
        code: "agent_pane_busy",
        message: expect.stringMatching(/terminal modes/),
      });
      expect(sends).toEqual([]);
    } finally {
      client.dispose();
    }
  });

  it.each([
    ["Rex 1.0.1's wording for a missing method", cliError('Error: block a5562f has no method "modes"; methods: format, size\n')],
    ["a method_not_found error", cliError("Error: method_not_found")],
    ["a payload without a screen field", { modes: [] }],
  ])("agent.start still launches on a server that reports no modes: %s", async (_label, reply) => {
    const { client, sends } = shellClient([reply]);
    try {
      await expect(start(client)).resolves.toMatchObject({ type: "agent_started" });
      expect(sends).toHaveLength(1);
    } finally {
      client.dispose();
    }
  });

  it("pane.reset_terminal does not report success on a failed read and polls until the screen is known", async () => {
    const { client, modesReads } = shellClient([timedOut(), ALTERNATE, PRIMARY]);
    try {
      await expect(client.resetTerminal(PANE, { expectedPid: 6000 })).resolves.toEqual({ type: "ok" });
      expect(modesReads()).toBe(3);
    } finally {
      client.dispose();
    }
  });

  it("pane.reset_terminal and agent.start reject with pane_not_found when the block disappears during modes inspection", async () => {
    const blockNotFound = Object.assign(new Error("block not found"), {
      code: 3,
      stderr: "Error: block not found: block:b-1",
    });
    const resetFixture = shellClient([blockNotFound]);
    try {
      await expect(resetFixture.client.resetTerminal(PANE, { expectedPid: 6000 })).rejects.toMatchObject({
        code: "pane_not_found",
      });
    } finally {
      resetFixture.client.dispose();
    }

    const startFixture = shellClient([blockNotFound]);
    try {
      await expect(start(startFixture.client)).rejects.toMatchObject({
        code: "pane_not_found",
      });
      expect(startFixture.sends).toEqual([]);
    } finally {
      startFixture.client.dispose();
    }
  });

  it("fails closed with zero writes when input_mode or modes probe fails across sendText, agentPrompt, paneSendKeys(checkWritable), and guardedSendKeys", async () => {
    let inputModeReply: unknown = { echo: false, canonical: false, signals: true };
    let modesReply: unknown = { screen: "primary", modes: [{ name: "bracketed_paste", number: 2004, set: true }] };
    const writes: string[] = [];

    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "hooks-fail-closed"),
      env: {},
      promptEnterDelayMs: 0,
      localCacheTtlMs: 60_000,
      readProcArgv: async () => ["claude"],
      execRex: async (args) => {
        const rest = args.filter((arg) => arg !== "--autostart=false");
        const json = (value: unknown) => ({ stdout: JSON.stringify(value), stderr: "" });
        if (rest[0] === "ls") return json({ sessions: [{ session_id: "session:s-1", label: "work" }] });
        if (rest[0] === "window") {
          return json({
            windows: [
              {
                window_id: "window:w-1",
                focused_block_id: "block:b-1",
                layers: [{ blocks: [{ block_id: "block:b-1", label: "claude", creator_name: "com.superlogical.terminal" }] }],
              },
            ],
          });
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest[rest.indexOf("-b") + 2];
          if (method === "process") {
            return json({
              child: { pid: 5000, name: "zsh" },
              foreground: { pid: 5100, name: "claude", argv0: "claude", argv: ["claude"], cwd: "/repo" },
            });
          }
          if (method === "program_status") return json({ records: [{ app: "claude", state: "idle" }] });
          if (method === "pwd") return json({ pwd: "file:///repo" });
          if (method === "title") return json({ title: "Claude" });
          if (method === "format") return json({ content: "❯ ", eof: true });
          if (method === "size") return json({ columns: 80, rows: 24 });
          if (method === "input_mode") {
            if (inputModeReply instanceof Error) throw inputModeReply;
            return json(inputModeReply);
          }
          if (method === "modes") {
            if (modesReply instanceof Error) throw modesReply;
            return json(modesReply);
          }
        }
        if (rest[0] === "send" || rest[0] === "send-key" || (rest[0] === "api" && rest.includes("block.event"))) {
          writes.push(rest.join(" "));
        }
        return json({});
      },
    });

    try {
      // Warm cache while writable.
      await client.listPanes();

      // 1. `input_mode` read failure -> fail closed on every write path with zero writes.
      inputModeReply = timedOut();
      await expect(client.sendText(PANE, "hello", { expectedPid: 5100 }, false)).rejects.toMatchObject({
        code: "unavailable",
      });
      await expect(client.sendText(PANE, "hello\nworld", { expectedPid: 5100 }, true)).rejects.toMatchObject({
        code: "unavailable",
      });
      await expect(client.agentPrompt({ target: PANE, text: "hi", expectedPid: 5100 })).rejects.toMatchObject({
        code: "unavailable",
      });
      await expect(client.paneSendKeys(PANE, ["enter"], { checkWritable: true })).rejects.toMatchObject({
        code: "unavailable",
        preWrite: true,
      });
      await expect(client.guardedSendKeys(PANE, "any-hash", ["enter"])).resolves.toMatchObject({
        type: "rejected",
        code: "unavailable",
      });
      expect(writes).toEqual([]);

      // 2. `checkWritable: true` in `paneSendKeys` enforces a fresh live check even with warm cache.
      inputModeReply = { echo: false, canonical: true, signals: true };
      await expect(client.paneSendKeys(PANE, ["enter"], { checkWritable: true })).rejects.toMatchObject({
        code: "agent_not_ready",
        preWrite: true,
      });
      expect(writes).toEqual([]);

      // 2b. `guardedSendKeys` re-checks `input_mode` inside `paneSendKeys({ checkWritable: true })` (TOCTOU guard).
      let inputModeCalls = 0;
      const toctouClient = createRexClient({
        home: dir,
        hookStateDir: join(dir, "hooks-toctou"),
        env: {},
        localCacheTtlMs: 60_000,
        readProcArgv: async () => ["claude"],
        execRex: async (args) => {
          const rest = args.filter((arg) => arg !== "--autostart=false");
          const json = (value: unknown) => ({ stdout: JSON.stringify(value), stderr: "" });
          if (rest[0] === "ls") return json({ sessions: [{ session_id: "session:s-1", label: "work" }] });
          if (rest[0] === "window") {
            return json({
              windows: [
                {
                  window_id: "window:w-1",
                  focused_block_id: "block:b-1",
                  layers: [{ blocks: [{ block_id: "block:b-1", label: "claude", creator_name: "com.superlogical.terminal" }] }],
                },
              ],
            });
          }
          if (rest[0] === "block" && rest[1] === "call") {
            const method = rest[rest.indexOf("-b") + 2];
            if (method === "process") {
              return json({
                child: { pid: 5000, name: "zsh" },
                foreground: { pid: 5100, name: "claude", argv0: "claude", argv: ["claude"], cwd: "/repo" },
              });
            }
            if (method === "format") return json({ content: "❯ ", eof: true });
            if (method === "size") return json({ columns: 80, rows: 24 });
            if (method === "input_mode") {
              inputModeCalls += 1;
              return json(
                inputModeCalls === 1
                  ? { echo: false, canonical: false, signals: true }
                  : { echo: false, canonical: true, signals: true },
              );
            }
          }
          if (rest[0] === "send-key") writes.push(rest.join(" "));
          return json({});
        },
      });
      try {
        await expect(
          toctouClient.guardedSendKeys(PANE, hashGuardedScreen("❯ "), ["enter"], { expectedPid: 5100 }),
        ).resolves.toMatchObject({
          type: "rejected",
          mode: "best-effort",
          code: "unavailable",
          message: expect.stringMatching(/password input|echo disabled/i),
        });
        expect(inputModeCalls).toBe(2);
        expect(writes).toEqual([]);
      } finally {
        toctouClient.dispose();
      }

      // 3. `modes` read failure -> bracketed sendText and agentPrompt fail closed with `unavailable` and zero writes.
      inputModeReply = { echo: false, canonical: false, signals: true };
      modesReply = cliError("Error: server unreachable");
      await expect(client.sendText(PANE, "line1\nline2", { expectedPid: 5100 }, true)).rejects.toMatchObject({
        code: "unavailable",
      });
      await expect(client.agentPrompt({ target: PANE, text: "line1\nline2", expectedPid: 5100 })).rejects.toMatchObject({
        code: "unavailable",
      });
      expect(writes).toEqual([]);

      // 4. `modes` returning block `not_found` -> rejects with `pane_not_found` and zero writes.
      modesReply = Object.assign(new Error("block not found"), {
        code: 3,
        stderr: "Error: block not found: block:b-1",
      });
      await expect(client.sendText(PANE, "line1\nline2", { expectedPid: 5100 }, true)).rejects.toMatchObject({
        code: "pane_not_found",
      });
      expect(writes).toEqual([]);
    } finally {
      client.dispose();
    }
  });
});
