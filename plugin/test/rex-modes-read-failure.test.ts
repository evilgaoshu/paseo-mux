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
});
