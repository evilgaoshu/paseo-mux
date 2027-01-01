/**
 * Without the input companion, text is typed into Pi's editor, where autocomplete takes the Enter and runs the
 * highlighted row: `/ne` runs `/new`. A `/word` that names no built-in and no listed command must not be typed (#693).
 */
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { listPiCommands } from "../server/harness/pi/commands.js";
import { inspectPiInput, piInputReachable } from "../server/harness/pi/input.js";
import { submitPiPrompt } from "../server/harness/pi/input-routing.js";
import type { HarnessAdapter, HarnessCommand, PromptDeliveryContext } from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";
import { makeFakeAdapter } from "./fake-harness.js";
import { cleanupPi, REF, startPi, waitFor } from "./pi-fake.js";

const IDLE_SCREEN = readFileSync(fileURLToPath(new URL("./fixtures/tui/pi/idle.screen.txt", import.meta.url)), "utf8");

const CAPS: BackendCapabilities = {
  closePane: true,
  processIdentity: { local: true, remote: false },
  guardedWrite: "best-effort",
  terminalAttach: true,
  ansiScreenRead: true,
  nativeInterrupt: false,
  liveSessionRef: false,
  requireRecognisedInputBox: false,
};

const UNKNOWN = ["/ne", "/nw", "/compac", "/ne ", "  /ne\n", "/NEW", "/Compact", "/deploy", "/quit", "/", "/ne!", "/rev", "/Review", "/skill:triag"];

let root: string;
let listed: readonly HarnessCommand[];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "pmx-pi-unknown-")));
  const files = {
    "agent/skills/triage/SKILL.md": "---\ndescription: Sort the logs\n---\nSteps\n",
    "agent/prompts/review.md": "Review\n",
    "work/.pi/prompts/ship.md": "Ship\n",
  };
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  listed = await listPiCommands({ cwd: join(root, "work"), host: { home: root, env: { PI_CODING_AGENT_DIR: join(root, "agent") } } });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await cleanupPi();
});

function prompted(paneId: string) {
  return {
    type: "agent_prompted" as const,
    agent: {
      terminal_id: paneId, pane_id: paneId, workspace_id: "w", tab_id: "t", name: "pi", agent: "pi",
      agent_status: "idle" as const, focused: true, interactive_ready: true, revision: 1,
      agent_session: { source: "tmux:pi", agent: "pi", kind: "path" as const, value: REF.value },
    },
  };
}

/** A pane without the input companion: every request is recorded, and `agent.prompt` types the text. */
function degraded(paneId = "tmux:%1") {
  const calls: string[] = [];
  const typed: string[] = [];
  const request = mockBackendRequest(async (method, params) => {
    calls.push(method);
    if (method === "pane.read") return { type: "pane_read", read: { pane_id: paneId, text: IDLE_SCREEN } };
    if (method !== "agent.prompt") throw new Error(`unexpected ${method}`);
    typed.push((params as { text: string }).text);
    return prompted(paneId);
  });
  const target = { pid: 4242, ref: REF, instanceId: "backend:4242@1", paneId, terminalId: paneId };
  const send = (text: string, ctx: Partial<PromptDeliveryContext> = {}) =>
    submitPiPrompt(target, text, {
      delivery: "auto", signal: new AbortController().signal, request, capabilities: () => CAPS, listedCommands: listed, ...ctx,
    });
  return { calls, typed, send };
}

const refusal = (text: string) => ({
  type: "rejected",
  message: expect.stringContaining(`does not know ${text.trim()} as a Pi command, so nothing was sent`),
});

describe("Pi without the input companion", () => {
  it.each(["auto", "steer"] as const)("refuses a /word that is no command, with nothing written (%s)", async (delivery) => {
    const pane = degraded();
    for (const text of UNKNOWN) expect(await pane.send(text, { delivery }), JSON.stringify(text)).toEqual(refusal(text));
    expect(pane.calls).toEqual([]);
  });

  it.each(["auto", "steer"] as const)("types known and listed commands, arguments, paths and text unchanged (%s)", async (delivery) => {
    const pane = degraded();
    const texts = [
      "/compact", "/compact keep the plan", "/skill:triage", "/skill:triage the logs", "/review", "/ship", "/review ",
      "/ne do it", "/deploy staging", "/ne\nand more", "hello", "look at /ne", "/tmp/foo.txt", "/Users/x/y", "/etc/", "//",
    ];
    for (const text of texts) expect(await pane.send(text, { delivery }), JSON.stringify(text)).toEqual({ type: "accepted" });
    expect(pane.typed).toEqual(texts);
  });

  it("types the built-ins that switch or act on the session", async () => {
    const pane = degraded();
    const texts = ["/new", "/clone", "/session", "/hotkeys"];
    for (const text of texts) expect(await pane.send(text), text).toEqual({ type: "accepted" });
    expect(pane.typed).toEqual(texts);
  });

  it("has only the built-ins while the command list is empty or not there", async () => {
    for (const listedCommands of [undefined, []]) {
      const pane = degraded();
      expect(await pane.send("/review", { listedCommands })).toEqual(refusal("/review"));
      expect(await pane.send("/compact", { listedCommands })).toEqual({ type: "accepted" });
      expect(pane.typed).toEqual(["/compact"]);
    }
  });

  it("checks a remote pane against the same list", async () => {
    const pane = degraded("hc:box/pane");
    expect(await pane.send("/ne")).toEqual(refusal("/ne"));
    expect(pane.calls).toEqual([]);
    const texts = ["/compact", "/review", "/skill:triage"];
    for (const text of texts) expect(await pane.send(text)).toEqual({ type: "accepted" });
    expect(pane.typed).toEqual(texts);
  });

  it("checks a chat's first message against the list read on open, as not written", async () => {
    const pane = degraded("pane");
    const agent: AgentInfo = { terminal_id: "pane", pane_id: "pane", agent: "fake", name: "demo", agent_status: "idle",
      agent_session: { source: "herdr:fake", agent: "fake", kind: "id", value: "fake-session-1" },
      workspace_id: "w", tab_id: "t", focused: true, screen_detection_skipped: false, state_labels: {}, tokens: {},
      launch_pending: false, interactive_ready: true, state_change_seq: 0, completion_seq: null, cwd: root, revision: 0 };
    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(),
      listCommands: async () => listed,
      classifySlashInput: piAdapter.classifySlashInput,
      // The list and delivery the session hands over; writes stay recorded by the pane.
      submitPrompt: (_target, text, { listedCommands, delivery }) => pane.send(text, { listedCommands, delivery }),
    };
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("s", bindingOf(agent, adapter), {
      adapter, listAgents: async () => [structuredClone(agent)],
      request: mockBackendRequest(async (method) => method === "pane.process_info"
        ? { type: "pane_process_info", process_info: { pane_id: "pane", foreground_process_group_id: 100, tty: "/dev/pts/fake", foreground_processes: [{ pid: 100, name: "fake" }] } }
        : method === "pane.read" ? { type: "pane_read", read: { pane_id: "pane", text: IDLE_SCREEN } } : { type: "ok" }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });
    try {
      await session.open({ cwd: root, env: {}, mcpServers: {}, settings: {}, persist: true }, "skip");
      const send = (id: string, text: string) =>
        session.prompt({ clientMessageId: id, delivery: "auto", input: { type: "message", content: [{ type: "text", text }] } });
      await send("p1", "/ne");
      expect(events.filter((e) => e.type === "session.prompt_result").map((e) => e.result))
        .toEqual([{ type: "failed", error: expect.objectContaining({ code: "not_written" }) }]);
      expect(pane.typed).toEqual([]);
      await send("p2", "/review");
      expect(pane.typed).toEqual(["/review"]);
    } finally {
      await session.close();
    }
  });
});

describe("Pi with the input companion", () => {
  it("hands the same text to the companion as before", async () => {
    const companion = await startPi();
    await waitFor(() => piInputReachable(process.pid, companion.deps));
    const { instanceId } = await inspectPiInput(process.pid, REF, undefined, companion.deps);
    const target = { pid: process.pid, instanceId, paneId: "tmux:%1", terminalId: "tmux:%1", ref: REF };
    const writes: string[] = [];
    const request = mockBackendRequest(async (method) => {
      if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: IDLE_SCREEN } };
      writes.push(method);
      return { type: "ok" };
    });
    const send = (text: string, delivery: "auto" | "steer") =>
      submitPiPrompt(target, text, { delivery, signal: new AbortController().signal, request, capabilities: () => CAPS, listedCommands: listed },
        { inputDeps: companion.deps });
    expect(await send("/ne", "auto")).toEqual({ type: "accepted" });
    companion.pi.idle = false;
    expect(await send("/NEW", "steer")).toEqual({ type: "accepted" });
    expect(companion.pi.sent.map((item) => item.text)).toEqual(["/ne", "/NEW"]);
    expect(writes).toEqual([]);
  });
});
