import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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

  it.each([
    ["the block disappears", cliError("Error: block not found: block:b-1")],
    ["the read fails", cliError("Error: server unreachable")],
  ])("pane.reset_terminal does not report a sent command as unsent when %s afterwards", async (_label, error) => {
    const { client, sends } = shellClient([error]);
    try {
      const failure = await client.resetTerminal(PANE, { expectedPid: 6000 }).catch((e: unknown) => e);
      expect(failure).toMatchObject({ code: "rex_error" });
      expect((failure as { preWrite?: boolean }).preWrite).toBeFalsy();
      expect(sends).toHaveLength(1);
    } finally {
      client.dispose();
    }
  });

  it("agent.start reports pane_not_found when the block disappears before anything is written", async () => {
    const { client, sends } = shellClient([cliError("Error: block not found: block:b-1")]);
    try {
      await expect(start(client)).rejects.toMatchObject({ code: "pane_not_found", preWrite: true });
      expect(sends).toEqual([]);
    } finally {
      client.dispose();
    }
  });
});

describe("Rex write guards when a mode read fails", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pmx-rex-guard-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const RAW = { echo: false, canonical: false, signals: true };
  const PASTE = { screen: "primary", modes: [{ name: "bracketed_paste", number: 2004, set: true }] };

  type Reply = () => { stdout: string; stderr: string };
  const json = (value: unknown) => ({ stdout: JSON.stringify(value), stderr: "" });
  const ok = (value: unknown): Reply => () => json(value);
  const fail =
    (error: Error): Reply =>
    () => {
      throw error;
    };

  /** A Rex server with one block running an idle agent; `replies` answers its two mode queries. */
  function agentClient() {
    const writes: string[] = [];
    const replies: { input_mode: Reply; modes: Reply } = { input_mode: ok(RAW), modes: ok(PASTE) };
    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "hooks"),
      env: {},
      promptEnterDelayMs: 0,
      readProcArgv: async () => ["claude"],
      execRex: async (args) => {
        const rest = args.filter((arg) => arg !== "--autostart=false");
        if (rest[0] === "ls") return json({ sessions: [{ session_id: "session:s-1", label: "work" }] });
        if (rest[0] === "window") return json({ windows: [{ window_id: "window:w-1", focused_block_id: "block:b-1" }] });
        if (rest[0] === "block" && rest[1] === "ls") {
          return json({ blocks: [{ block_id: "block:b-1", window_id: "window:w-1", creator_name: "com.superlogical.terminal" }] });
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest[rest.indexOf("-b") + 2];
          if (method === "input_mode" || method === "modes") return replies[method]();
          if (method === "process") {
            return json({ child: { pid: 5000, name: "zsh" }, foreground: { pid: 5100, name: "claude", argv0: "claude" } });
          }
          if (method === "program_status") return json({ records: [{ app: "claude", state: "idle" }] });
          if (method === "format") return json({ content: "\u276f ", eof: true });
          return json({});
        }
        if (rest[0] === "send" || rest[0] === "send-key" || rest[0] === "api") writes.push(rest.join(" "));
        return json({});
      },
    });
    return { client, writes, replies };
  }

  type Client = ReturnType<typeof createRexClient>;
  const paths: Array<[string, (client: Client) => Promise<unknown>]> = [
    ["send_text", (c) => c.sendText(PANE, "hello", { expectedPid: 5100 })],
    ["bracketed send_text", (c) => c.sendText(PANE, "a\nb", { expectedPid: 5100 }, true)],
    ["agent.prompt", (c) => c.agentPrompt({ target: PANE, text: "hi", expectedPid: 5100 })],
    ["checked send_keys", (c) => c.paneSendKeys(PANE, ["enter"], { checkWritable: true })],
    ["pane.reset_terminal", (c) => c.resetTerminal(PANE, { expectedPid: 5100 })],
  ];

  it.each(paths)("%s writes nothing and reports a refusal when input_mode cannot be read", async (_label, run) => {
    const { client, writes, replies } = agentClient();
    replies.input_mode = fail(timedOut());
    try {
      await expect(run(client)).rejects.toMatchObject({ code: "unavailable", preWrite: true });
      expect(writes).toEqual([]);
    } finally {
      client.dispose();
    }
  });

  it("guarded_send_keys rejects with zero keys when input_mode cannot be read", async () => {
    const { client, writes, replies } = agentClient();
    replies.input_mode = fail(timedOut());
    try {
      await expect(client.guardedSendKeys(PANE, "any-hash", ["enter"])).resolves.toMatchObject({ type: "rejected" });
      expect(writes).toEqual([]);
    } finally {
      client.dispose();
    }
  });

  it.each(paths.filter(([label]) => label === "bracketed send_text" || label === "agent.prompt"))(
    "%s writes nothing and reports a refusal when modes cannot be read",
    async (_label, run) => {
      for (const [reply, code] of [
        [fail(cliError("Error: server unreachable")), "unavailable"],
        [fail(cliError("Error: block not found: block:b-1")), "pane_not_found"],
      ] as const) {
        const { client, writes, replies } = agentClient();
        replies.modes = reply;
        try {
          await expect(run(client)).rejects.toMatchObject({ code, preWrite: true });
          expect(writes).toEqual([]);
        } finally {
          client.dispose();
        }
      }
    },
  );

  it("keeps written_not_submitted when input_mode fails after the text was typed", async () => {
    const { client, writes, replies } = agentClient();
    let reads = 0;
    replies.input_mode = () => (reads++ === 0 ? json(RAW) : fail(timedOut())());
    try {
      await expect(client.agentPrompt({ target: PANE, text: "hi", expectedPid: 5100 })).rejects.toMatchObject({
        code: "written_not_submitted",
      });
      expect(writes).toHaveLength(1);
    } finally {
      client.dispose();
    }
  });

  it.each([
    ["Rex 1.0.1's wording", (m: string) => `Error: block a5562f has no method "${m}"; methods: format, size`],
    ["a method_not_found error", () => "Error: method_not_found"],
    ["an unknown API method", (m: string) => `Error: unknown API method ${m}`],
    ["Windows Rex", (m: string) => `Error: ${m} not supported on this platform (code=not_found)`],
  ])("a server without the mode methods stays writable: %s", async (_label, wording) => {
    for (const [, run] of paths.slice(0, 4)) {
      const { client, writes, replies } = agentClient();
      replies.input_mode = fail(cliError(wording("input_mode")));
      replies.modes = fail(cliError(wording("modes")));
      try {
        await run(client);
        expect(writes.length).toBeGreaterThan(0);
      } finally {
        client.dispose();
      }
    }
  });
});
